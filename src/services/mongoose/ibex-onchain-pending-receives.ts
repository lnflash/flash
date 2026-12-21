import { parseRepositoryError } from "./utils"
import { IbexOnChainPendingReceive } from "./schema"

// ENG-925: IBEX lists an on-chain receive only once it settles, but calls the
// on-chain webhook at once (INITIATED/MEMPOOL) and again per status change.
// This store keeps the receive visible as PENDING in the history until IBEX
// reports CONFIRMED (or FAILED), and remembers which pushes went out so a
// status change or a retried delivery never pushes twice.
//
// One document per IBEX transactionId (unique index). A final document stays
// only to dedupe late or retried deliveries; the TTL index removes it.

const DAY_MS = 24 * 60 * 60 * 1000

// An open receive IBEX never finalized drops out of the history after this
// long without a status update, so a lost CONFIRMED webhook cannot leave a
// pending row behind forever.
export const OPEN_RECEIVE_TTL_MS = 14 * DAY_MS
// Long enough to absorb any IBEX redelivery of a final status.
export const FINAL_RECEIVE_TTL_MS = 3 * DAY_MS

export const IBEX_ONCHAIN_FINAL_STATUSES = ["CONFIRMED", "FAILED"] as const
export const IBEX_ONCHAIN_OPEN_STATUSES = ["INITIATED", "MEMPOOL", "BLOCKCHAIN"] as const

export type OnChainPushKind = "pending" | "received"

// Every read or write of this store, from the webhook or the history, gives
// up after this long and fails open.
export const PENDING_RECEIVES_TIMEOUT_MS = 3_000

// Only wallets whose settled IBEX rows appear in the history: a pending row
// on any other wallet would show and then vanish with no settled row after it.
export const PENDING_RECEIVE_WALLET_CURRENCIES: readonly string[] = ["USD", "USDT"]

export const withTimeout = async <T>(
  promise: Promise<T>,
  ms: number = PENDING_RECEIVES_TIMEOUT_MS,
): Promise<T | Error> => {
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<Error>((resolve) => {
    timer = setTimeout(() => resolve(new Error(`timed out after ${ms} ms`)), ms)
    timer.unref?.()
  })
  try {
    return await Promise.race([promise, timeout])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

export type UpsertIbexOnChainReceiveArgs = {
  ibexTransactionId: string
  ibexLedgerTransactionId?: string
  walletId: string
  walletCurrency: string
  // In the credited account's currency, as IBEX reports it.
  amount?: number
  currencyId?: number
  transactionTypeId?: number
  amountSat?: number
  feeSat?: number
  txid?: string
  address?: string
  confirmations?: number
  status: string
  final: boolean
  now?: Date
}

export type UpsertIbexOnChainReceiveResult =
  | { record: IbexOnChainPendingReceiveRecord }
  // The open delivery changed nothing: the record is already final, or a
  // concurrent delivery for the same receive inserted it first.
  | { notApplied: true }

const isDuplicateKeyError = (error: unknown): boolean =>
  (error as { code?: number } | null)?.code === 11000

// $set only what this delivery carries: a later status call without an
// address or txid must not wipe what an earlier call stored.
const definedOnly = (fields: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined))

export const IbexOnChainPendingReceivesRepository = () => {
  const upsert = async ({
    now = new Date(),
    final,
    ibexTransactionId,
    ...fields
  }: UpsertIbexOnChainReceiveArgs): Promise<
    UpsertIbexOnChainReceiveResult | RepositoryError
  > => {
    const expireAt = new Date(
      now.getTime() + (final ? FINAL_RECEIVE_TTL_MS : OPEN_RECEIVE_TTL_MS),
    )
    // An open status never reopens a final record: a MEMPOOL retry landing
    // after CONFIRMED misses the filter, the upsert collides on the unique
    // ibexTransactionId, and the delivery is a no-op. The same duplicate key
    // also means a lost insert race between two concurrent open deliveries;
    // the winner holds the record and claims the push, so the loser is a
    // no-op too.
    const filter = final
      ? { ibexTransactionId }
      : { ibexTransactionId, final: { $ne: true } }
    try {
      const record = await IbexOnChainPendingReceive.findOneAndUpdate(
        filter,
        {
          $set: { ...definedOnly(fields), final, updatedAt: now, expireAt },
          $setOnInsert: { createdAt: now },
        },
        { upsert: true, new: true, lean: true },
      )
      if (!record) return parseRepositoryError(new Error("upsert returned no record"))
      return { record: record as IbexOnChainPendingReceiveRecord }
    } catch (err) {
      if (!final && isDuplicateKeyError(err)) return { notApplied: true }
      return parseRepositoryError(err)
    }
  }

  // Atomically claims the right to send one push of this kind for this
  // receive. true = this caller sends it; false = it was already sent (or the
  // record does not exist).
  const claimPush = async ({
    ibexTransactionId,
    kind,
    now = new Date(),
  }: {
    ibexTransactionId: string
    kind: OnChainPushKind
    now?: Date
  }): Promise<boolean | RepositoryError> => {
    const field = kind === "pending" ? "pendingPushSentAt" : "receivedPushSentAt"
    try {
      const result = await IbexOnChainPendingReceive.updateOne(
        { ibexTransactionId, [field]: { $exists: false } },
        { $set: { [field]: now } },
      )
      return result.modifiedCount === 1
    } catch (err) {
      return parseRepositoryError(err)
    }
  }

  const listOpenByWalletIds = async ({
    walletIds,
    limit = 50,
    now = new Date(),
  }: {
    walletIds: string[]
    limit?: number
    now?: Date
  }): Promise<IbexOnChainPendingReceiveRecord[] | RepositoryError> => {
    if (walletIds.length === 0) return []
    try {
      const records = await IbexOnChainPendingReceive.find({
        walletId: { $in: walletIds },
        final: false,
        expireAt: { $gt: now },
      })
        .sort({ createdAt: -1 })
        .limit(limit)
        .lean()
      return records as IbexOnChainPendingReceiveRecord[]
    } catch (err) {
      return parseRepositoryError(err)
    }
  }

  // Atomically claims the live status push for a status further along than
  // any pushed before (rank 1 seen, 2 in a block, 3 final). false = an equal
  // or later status already went out, so a retry, a late open status, or a
  // second final status (FAILED after CONFIRMED) sends nothing.
  const claimLiveStatus = async ({
    ibexTransactionId,
    rank,
  }: {
    ibexTransactionId: string
    rank: number
  }): Promise<boolean | RepositoryError> => {
    try {
      const result = await IbexOnChainPendingReceive.updateOne(
        {
          ibexTransactionId,
          $or: [
            { liveStatusRank: { $exists: false } },
            { liveStatusRank: { $lt: rank } },
          ],
        },
        { $set: { liveStatusRank: rank } },
      )
      return result.modifiedCount === 1
    } catch (err) {
      return parseRepositoryError(err)
    }
  }

  return { upsert, claimPush, claimLiveStatus, listOpenByWalletIds }
}
