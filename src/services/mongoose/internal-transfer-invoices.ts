import type { InternalTransferOrigin } from "@domain/payment-splits"

import { parseRepositoryError } from "./utils"
import { InternalTransferInvoice } from "./schema"

const isDuplicateKeyError = (error: unknown): boolean =>
  (error as { code?: number } | null)?.code === 11000

// Typed RepositoryErrors, so every failure maps cleanly through error-map.
const toError = (error: unknown): RepositoryError => parseRepositoryError(error)

type InternalTransferInvoiceFields = {
  paymentHash: string
  senderWalletId?: string
  recipientWalletId?: string
  origin: InternalTransferOrigin
}

/**
 * Writes this sender's marker for the hash and says whether this call created
 * it (`created: false` when the same hash, sender and origin was already
 * marked). Markers are one row per (hash, sender, origin): another wallet
 * paying the same hash gets its own row. A caller that may later withdraw its
 * marker (deleteInternalTransferInvoice) must only do so when it created it.
 */
export const insertInternalTransferInvoice = async ({
  paymentHash,
  senderWalletId,
  recipientWalletId,
  origin,
}: InternalTransferInvoiceFields): Promise<{ created: boolean } | RepositoryError> => {
  try {
    await InternalTransferInvoice.create({
      paymentHash: paymentHash.toLowerCase(),
      senderWalletId,
      recipientWalletId,
      origin,
      createdAt: new Date(),
    })
    return { created: true }
  } catch (error) {
    if (isDuplicateKeyError(error)) return { created: false }
    return toError(error)
  }
}

/**
 * Marks a payment hash as an invoice Flash minted for one of its own transfers
 * (ENG-653), so a receive on it never triggers the recipient's payment splits.
 * Recording the same hash, sender and origin twice is a no-op.
 */
export const recordInternalTransferInvoice = async (
  fields: InternalTransferInvoiceFields,
): Promise<true | RepositoryError> => {
  const inserted = await insertInternalTransferInvoice(fields)
  return inserted instanceof Error ? inserted : true
}

/**
 * Withdraws a marker this process wrote for a payment that was then rejected
 * outright. Matches on origin and sender as well as the hash, so it only ever
 * removes the caller's own row: another wallet's marker for the same hash
 * stays, and the hash stays internal. Returns whether a row was removed.
 */
export const deleteInternalTransferInvoice = async ({
  paymentHash,
  senderWalletId,
  origin,
}: {
  paymentHash: string
  senderWalletId: string
  origin: InternalTransferOrigin
}): Promise<boolean | RepositoryError> => {
  try {
    const result = await InternalTransferInvoice.deleteOne({
      paymentHash: { $eq: paymentHash.toLowerCase() },
      senderWalletId: { $eq: senderWalletId },
      origin: { $eq: origin },
    })
    return result.deletedCount > 0
  } catch (error) {
    return toError(error)
  }
}

type LnSendKey = { paymentHash: string; senderWalletId: string }

const lnSendFilter = ({ paymentHash, senderWalletId }: LnSendKey) => ({
  paymentHash: { $eq: paymentHash.toLowerCase() },
  senderWalletId: { $eq: senderWalletId },
  origin: { $eq: "ln-send" satisfies InternalTransferOrigin },
})

const updateLnSend = async (
  key: LnSendKey,
  update: Record<string, unknown>,
): Promise<boolean | RepositoryError> => {
  try {
    const result = await InternalTransferInvoice.updateOne(lnSendFilter(key), update)
    return result.matchedCount > 0
  } catch (error) {
    return toError(error)
  }
}

/**
 * The ln-send marker doubles as the record of this sender's attempts on the
 * hash (app/payments/ln-send-status.ts). An attempt is opened before IBEX is
 * asked to pay and closed by its answer: with the transaction it became, or
 * with nothing when IBEX refused it outright. An attempt that is never closed
 * (IBEX timed out or answered 5xx) stays open, which is what stops its
 * unknown outcome being reported as failed. Each returns whether a marker was
 * there to update.
 */
export const openLnSendAttempt = (key: LnSendKey) =>
  updateLnSend(key, {
    $inc: { openAttempts: 1 },
    $unset: { lastReadStatus: "", lastReadAt: "" },
  })

export const closeLnSendAttempt = ({
  ibexTransactionId,
  ...key
}: LnSendKey & { ibexTransactionId?: string }) =>
  updateLnSend(key, {
    $inc: { openAttempts: -1 },
    ...(ibexTransactionId
      ? { $addToSet: { ibexTransactionIds: ibexTransactionId } }
      : {}),
    $unset: { lastReadStatus: "", lastReadAt: "" },
  })

export type LnSendRecord = {
  ibexTransactionIds: string[]
  openAttempts: number
  settled: boolean
  lastRead?: { status: "pending" | "failed"; at: Date }
}

/**
 * This sender's own ln-send marker for the hash, or null. Unlike
 * isInternalTransferInvoice it answers for one wallet only: it is how a read
 * of a payment's outcome is tied to the wallet that sent it.
 */
export const findLnSend = async (
  key: LnSendKey,
): Promise<LnSendRecord | null | RepositoryError> => {
  try {
    const row = await InternalTransferInvoice.findOne(lnSendFilter(key), {
      _id: 0,
      ibexTransactionIds: 1,
      openAttempts: 1,
      sendStatus: 1,
      lastReadStatus: 1,
      lastReadAt: 1,
    }).lean()
    if (!row) return null
    const lastReadStatus = row.lastReadStatus as "pending" | "failed" | null | undefined
    return {
      ibexTransactionIds: row.ibexTransactionIds ?? [],
      openAttempts: row.openAttempts ?? 0,
      settled: row.sendStatus === "success",
      lastRead:
        lastReadStatus && row.lastReadAt
          ? { status: lastReadStatus, at: row.lastReadAt }
          : undefined,
    }
  } catch (error) {
    return toError(error)
  }
}

/**
 * The send's own answer to the user was "pending": IBEX accepted it but had
 * not settled or failed it yet. Marks it for the outcome push.
 */
export const markLnSendAnsweredPending = (
  key: LnSendKey,
  { at, checkAfter }: { at: Date; checkAfter: Date },
) =>
  updateLnSend(key, {
    $set: {
      outcomeNotifyPending: true,
      outcomeNotifyPendingAt: at,
      outcomeCheckAfter: checkAfter,
    },
  })

export type LnSendAwaitingOutcome = LnSendKey & { pendingAt: Date }

/**
 * Sends waiting for their outcome push whose next check is due, the longest
 * due first. A send that is still undecided is pushed back
 * (deferLnSendOutcomeCheck), so it cannot hold a place ahead of newer sends.
 */
export const listLnSendsAwaitingOutcome = async ({
  dueBy,
  limit,
}: {
  dueBy: Date
  limit: number
}): Promise<LnSendAwaitingOutcome[] | RepositoryError> => {
  try {
    const rows = await InternalTransferInvoice.find(
      {
        outcomeNotifyPending: { $eq: true },
        origin: { $eq: "ln-send" satisfies InternalTransferOrigin },
        outcomeCheckAfter: { $lte: dueBy },
      },
      {
        _id: 0,
        paymentHash: 1,
        senderWalletId: 1,
        outcomeNotifyPendingAt: 1,
        createdAt: 1,
      },
    )
      .sort({ outcomeCheckAfter: 1 })
      .limit(limit)
      .lean()
    return rows
      .filter((row) => typeof row.senderWalletId === "string")
      .map((row) => ({
        paymentHash: row.paymentHash,
        senderWalletId: row.senderWalletId as string,
        pendingAt: row.outcomeNotifyPendingAt ?? row.createdAt,
      }))
  } catch (error) {
    return toError(error)
  }
}

/** Not decided yet: look again at `checkAfter`. */
export const deferLnSendOutcomeCheck = (key: LnSendKey, checkAfter: Date) =>
  updateLnSend(key, { $set: { outcomeCheckAfter: checkAfter } })

/**
 * Takes the right to send this send's outcome push. True for exactly one
 * caller, however many loops race for it; false once it is taken.
 */
export const claimLnSendOutcomeNotice = async (
  key: LnSendKey,
  now: Date,
): Promise<boolean | RepositoryError> => {
  try {
    const result = await InternalTransferInvoice.updateOne(
      { ...lnSendFilter(key), outcomeNotifyPending: { $eq: true } },
      { $unset: { outcomeNotifyPending: "" }, $set: { outcomeNotifiedAt: now } },
    )
    return result.modifiedCount > 0
  } catch (error) {
    return toError(error)
  }
}

/**
 * Stops waiting for an outcome that will not be read back (too many attempts,
 * or the window passed) without sending anything.
 */
export const dropLnSendOutcomeNotice = (key: LnSendKey) =>
  updateLnSend(key, { $unset: { outcomeNotifyPending: "" } })

/** One of the sender's transactions for the hash settled. Final. */
export const markLnSendSettled = (key: LnSendKey) =>
  updateLnSend(key, {
    $set: { sendStatus: "success" },
    $unset: { lastReadStatus: "", lastReadAt: "" },
  })

/**
 * Remembers a non-final answer for a short while. Only written while the
 * attempts it was read from are still the only ones: a newer attempt drops it.
 */
export const noteLnSendRead = async ({
  status,
  at,
  readFrom,
  ...key
}: LnSendKey & {
  status: "pending" | "failed"
  at: Date
  readFrom: { ibexTransactionIds: string[]; openAttempts: number }
}): Promise<true | RepositoryError> => {
  try {
    await InternalTransferInvoice.updateOne(
      {
        ...lnSendFilter(key),
        ibexTransactionIds: { $eq: readFrom.ibexTransactionIds },
        openAttempts: { $eq: readFrom.openAttempts },
      },
      { $set: { lastReadStatus: status, lastReadAt: at } },
    )
    return true
  } catch (error) {
    return toError(error)
  }
}

export type InternalTransferInvoiceRecord = {
  paymentHash: string
  senderWalletId?: string
  recipientWalletId?: string
  origin: InternalTransferOrigin
}

// Markers are one row per (hash, sender, origin); a hash legitimately has a
// handful at most. The cap only bounds a pathological read.
const MAX_MARKERS_PER_HASH = 10

/**
 * Every live marker for the hash (any sender, any origin), for readers that
 * must see who else claimed it. Returns [] once the TTL has expired them.
 */
export const listInternalTransferInvoices = async (
  paymentHash: string,
): Promise<InternalTransferInvoiceRecord[] | RepositoryError> => {
  try {
    const rows = await InternalTransferInvoice.find(
      { paymentHash: { $eq: paymentHash.toLowerCase() } },
      { _id: 0, paymentHash: 1, senderWalletId: 1, recipientWalletId: 1, origin: 1 },
    )
      .limit(MAX_MARKERS_PER_HASH)
      .lean()
    return rows.map((row) => ({
      paymentHash: row.paymentHash,
      senderWalletId: row.senderWalletId ?? undefined,
      recipientWalletId: row.recipientWalletId ?? undefined,
      origin: row.origin as InternalTransferOrigin,
    }))
  } catch (error) {
    return toError(error)
  }
}

/**
 * True while ANY marker exists for the hash, whoever wrote it and whatever its
 * origin: one Flash payer is enough to make the receive Flash-to-Flash.
 */
export const isInternalTransferInvoice = async (
  paymentHash: string,
): Promise<boolean | RepositoryError> => {
  try {
    const found = await InternalTransferInvoice.exists({
      paymentHash: { $eq: paymentHash.toLowerCase() },
    })
    return found !== null
  } catch (error) {
    return toError(error)
  }
}
