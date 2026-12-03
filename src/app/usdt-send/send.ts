import { randomUUID } from "crypto"

import {
  formatUsdtMicro,
  parseEthereumAddress,
  parseUsdtMicro,
  ProviderSendStatus,
} from "@domain/usdt-send"

/**
 * Outbound USDT (ERC-20, Ethereum) for the signed-in account.
 *
 *   capability → quote (exact amount, fee, total, expiry) → submit(quoteId,
 *   idempotencyKey) → status, read back on every reopen.
 *
 * Money rules this file owns:
 *   - One approval = one transfer. (account, idempotencyKey) and quoteId are
 *     both unique in the store; any repeat returns the send already made.
 *   - The send is stored SUBMITTING *before* the provider is called. A crash
 *     or an unknown provider answer leaves it SUBMITTING/UNCERTAIN; nothing
 *     here ever calls the provider's submit a second time for a send.
 *   - FAILED means a known local expiry before the provider call, an explicit
 *     provider refusal, or a failed status for this exact transfer. "Not found"
 *     never fails a send.
 *   - Simulated and live sends never mix: each provider sees only its own.
 */

// The last five are used only by the live TEST pilot (live-send.ts). The
// public API shows them through presentSend's mapping.
export type UsdtSendStatus =
  | "SUBMITTING"
  | "PENDING"
  | "UNCERTAIN"
  | "COMPLETED"
  | "FAILED"
  | "COLLECTING"
  | "COLLECTED"
  | "DISPATCHING"
  | "REFUNDING"
  | "REFUNDED"
export type PublicUsdtSendStatus =
  | "SUBMITTING"
  | "PENDING"
  | "UNCERTAIN"
  | "COMPLETED"
  | "FAILED"
  | "REFUNDED"
export const PUBLIC_USDT_SEND_STATUSES: readonly PublicUsdtSendStatus[] = [
  "SUBMITTING",
  "PENDING",
  "UNCERTAIN",
  "COMPLETED",
  "FAILED",
  "REFUNDED",
]
export type UsdtSendMode = "LIVE" | "SIMULATED" | "UNAVAILABLE"
export type UnavailableReason =
  | "PROVIDER_CONTRACT_UNVERIFIED"
  | "NO_USDT_WALLET"
  | "ACCOUNT_LEVEL"
  | "DISABLED"
  | "QUOTE_ONLY"

export type UsdtSendErrorCode =
  | "UNAVAILABLE"
  | "INVALID_ADDRESS"
  | "INVALID_AMOUNT"
  | "BELOW_MINIMUM"
  | "ABOVE_MAXIMUM"
  | "INSUFFICIENT_BALANCE"
  | "NOT_YOUR_WALLET"
  | "FEE_QUOTE_UNAVAILABLE"
  | "RATE_LIMITED"
  | "NOT_FOUND"
  | "QUOTE_EXPIRED"
  | "INVALID_IDEMPOTENCY_KEY"
  | "IDEMPOTENCY_KEY_REUSED"
  | "TEMPORARILY_UNAVAILABLE"
  | "TRANSFER_IN_PROGRESS"

export const USDT_SEND_ERROR_CODES: readonly UsdtSendErrorCode[] = [
  "UNAVAILABLE",
  "INVALID_ADDRESS",
  "INVALID_AMOUNT",
  "BELOW_MINIMUM",
  "ABOVE_MAXIMUM",
  "INSUFFICIENT_BALANCE",
  "NOT_YOUR_WALLET",
  "FEE_QUOTE_UNAVAILABLE",
  "RATE_LIMITED",
  "NOT_FOUND",
  "QUOTE_EXPIRED",
  "INVALID_IDEMPOTENCY_KEY",
  "IDEMPOTENCY_KEY_REUSED",
  "TEMPORARILY_UNAVAILABLE",
  "TRANSFER_IN_PROGRESS",
]

const MESSAGES: Record<UsdtSendErrorCode, string> = {
  UNAVAILABLE: "USDT Send is not available for this account.",
  INVALID_ADDRESS: "Enter a valid Ethereum address.",
  INVALID_AMOUNT: "Enter an amount in USDT with up to 6 decimals.",
  BELOW_MINIMUM: "The amount is below the minimum.",
  ABOVE_MAXIMUM: "The amount is above the maximum.",
  INSUFFICIENT_BALANCE: "Not enough USDT to cover the amount and fee.",
  NOT_YOUR_WALLET: "This wallet cannot send USDT.",
  FEE_QUOTE_UNAVAILABLE: "The network fee could not be quoted. Nothing was sent.",
  RATE_LIMITED: "Too many attempts. Try again shortly.",
  NOT_FOUND: "Not found.",
  QUOTE_EXPIRED: "This quote expired. Nothing was sent. Review a new quote.",
  INVALID_IDEMPOTENCY_KEY: "Invalid request.",
  IDEMPOTENCY_KEY_REUSED: "This approval was already used for another send.",
  TEMPORARILY_UNAVAILABLE: "USDT Send is temporarily unavailable.",
  TRANSFER_IN_PROGRESS:
    "The same transfer is still being settled. Check its status before sending it again.",
}

export class UsdtSendError extends Error {
  constructor(readonly code: UsdtSendErrorCode) {
    super(MESSAGES[code])
    this.name = "UsdtSendError"
  }
}

export const NETWORK = "ethereum" as const
export const ASSET = "USDT" as const

export type Quote = {
  id: string
  accountId: string
  walletId: string
  simulated: boolean
  address: string
  amountMicro: string
  feeMicro: string
  totalMicro: string
  createdAt: Date
  expiresAt: Date
  /** Live TEST pilot terms. Absent on simulated quotes. */
  live?: LiveQuoteTerms
}

export type LiveQuoteTerms = {
  /**
   * The stage the quote was priced in. A quote-only quote is a preview: no
   * later stage can authorize it.
   */
  stage: "quote-only" | "funded"
  /** Present on funded quotes only; quote-only has no clearing account. */
  clearingAccountId?: string
  /** The one IBEX send-info created for this quote (unique). */
  sendInfoId: string
  /** IBEX's estimate rounded up to a whole micro (record only). */
  estimateMicro: string
  /** IBEX's feeAmount exactly as written in the response. */
  estimateText: string
  estimateCurrencyId: number
  /** SHA-256 of the exact fee response bytes. */
  estimateSha256: string
  /** The fee response text (truncated), kept as evidence. */
  estimateBody: string
  /** The configured TEST margin; fee = ceil_cent(estimate + margin), once. */
  marginMicro: string
  /** Digest of the exact transfer an owner approves. Funded quotes only. */
  approvalDigest?: string
  /** The single-transfer TEST permit this funded quote was priced under. */
  permitId?: string
  /**
   * Set on every quote priced by a production policy, and only there. TEST
   * policies never move a row that has it; production never moves one that
   * lacks it.
   */
  environment?: "production"
  /**
   * Production terms the approval digest was computed from, so the row
   * verifies itself after the configuration changes.
   */
  production?: {
    stage: "private-quote" | "pilot" | "general"
    /** Pilot only (productionPilotDigest). */
    maxTotalMicro?: string
    boundTotalMicro?: string
    acceptanceRef?: string
  }
}

/** One internal-rail invoice pay: collection or refund. */
export type LiveLeg = {
  hash: string
  bolt11: string
  mintedAt: Date
  /** The issuer's invoice transaction the mint answered (pre-pay re-read). */
  invoiceTransactionId?: string
  /** Set by compare-and-set before the one pay call. Never cleared. */
  payStartedAt?: Date
  debitTransactionId?: string
  creditTransactionId?: string
}

export type LiveEvidenceEntry = {
  recipient?: { sendInfoId?: string; address?: string; networkTransactionId?: string }
  at: Date
  kind: string
  ref?: string
  sha256?: string
  detail?: string
}

export type LiveSendData = LiveQuoteTerms & {
  /**
   * Open-transfer lock (openTransferLock): unique while set, cleared only by
   * a confirmed terminal transition.
   */
  openLock?: string | null
  uncertainLeg?: "collect" | "dispatch"
  /** First verified "failed" read of the dispatch; a refund needs a second. */
  dispatchFailedSeenAt?: Date | null
  /** Recipient facts from a signed webhook for the dispatch transaction. */
  recipient?: { sendInfoId?: string; address?: string; networkTransactionId?: string }
  /** Why an operator must look (never set by a client). */
  followUp?: string | null
  collect?: LiveLeg
  dispatchStartedAt?: Date
  /**
   * Last lost-dispatch recovery poll (UNCERTAIN, no provider id): what was
   * scanned and why nothing could be adopted.
   */
  recovery?: {
    checkedAt: Date
    attempts: number
    reason: string
    rows: number
    candidates: number
  }
  /** Worker lease (live-worker.ts). Not a money guard; compare-and-sets are. */
  lease?: { id: string; until: Date } | null
  refund?: LiveLeg & { attempt: number }
  actualFeeMicro?: string
  feeVarianceMicro?: string
  providerFee?: Record<string, string>
  evidence?: LiveEvidenceEntry[]
}

export type Send = {
  id: string
  accountId: string
  walletId: string
  simulated: boolean
  quoteId: string
  idempotencyKey: string
  address: string
  amountMicro: string
  feeMicro: string
  totalMicro: string
  status: UsdtSendStatus
  providerTransactionId?: string
  txHash?: string
  failureReason?: string
  createdAt: Date
  updatedAt: Date
  checkedAt?: Date
  /** Live TEST pilot legs and evidence. Absent on simulated sends. */
  live?: LiveSendData
}

export type SendPatch = Partial<
  Pick<
    Send,
    "status" | "providerTransactionId" | "txHash" | "failureReason" | "checkedAt"
  >
>

export interface UsdtSendStore {
  insertQuote(q: Quote): Promise<void>
  getQuote(accountId: string, id: string): Promise<Quote | null>
  /** "duplicate" when (accountId, idempotencyKey) or quoteId already exists. */
  insertSend(s: Send): Promise<"inserted" | "duplicate" | "insufficient_balance">
  findSendByKey(accountId: string, key: string): Promise<Send | null>
  findSendByQuote(quoteId: string): Promise<Send | null>
  getSend(accountId: string, id: string): Promise<Send | null>
  /** Compare-and-set on status. Returns the updated send, or null if it moved. */
  transition(id: string, from: UsdtSendStatus[], patch: SendPatch): Promise<Send | null>
  touch(id: string, at: Date): Promise<void>
  listSends(accountId: string, simulated: boolean, limit: number): Promise<Send[]>
}

export type SubmitOutcome =
  | {
      kind: "accepted"
      transactionId: string
      status: ProviderSendStatus
      txHash?: string
    }
  | { kind: "rejected"; reason: string }
  | { kind: "unknown"; detail: string }

export type ReadOutcome =
  | { kind: "found"; transactionId: string; status: ProviderSendStatus; txHash?: string }
  | { kind: "not_found" }
  | { kind: "unavailable" }

export type Capability =
  | { available: true; minMicro: bigint; maxMicro: bigint }
  | { available: false; reason: UnavailableReason }

export interface UsdtSendProvider {
  readonly simulated: boolean
  capability(accountId: string): Promise<Capability>
  /** Exact fee in micro-USDT that will be debited on top of the amount. */
  quoteFee(args: {
    walletId: string
    address: string
    amountMicro: bigint
  }): Promise<bigint | undefined>
  /** Spendable micro-USDT for the wallet as the provider will see it. */
  balanceMicro(args: { accountId: string; walletId: string }): Promise<bigint>
  submit(send: Send): Promise<SubmitOutcome>
  read(send: Send): Promise<ReadOutcome>
}

export type UsdtSendDeps = {
  store: UsdtSendStore
  provider: UsdtSendProvider
  /** The account's own USDT wallet id, or undefined. */
  usdtWalletOf(accountId: string): Promise<string | undefined>
  /** Throws UsdtSendError("RATE_LIMITED") when over budget. */
  limit(accountId: string, op: "quote" | "submit"): Promise<void>
  now?: () => Date
  newId?: () => string
  report?: (event: string, data: Record<string, unknown>) => void
}

export const QUOTE_TTL_MS = 120_000
// A SUBMITTING send this old has lost its request (crash, deploy, timeout).
// It becomes UNCERTAIN; it is never submitted again.
export const SUBMIT_STALE_MS = 60_000
// Provider read-backs per send are throttled to one per this interval.
export const RECHECK_MS = 3_000
const TERMINAL: UsdtSendStatus[] = ["COMPLETED", "FAILED"]
const KEY = /^[A-Za-z0-9_-]{16,128}$/
const MAX_LIST = 50

export type CapabilityView = {
  mode: UsdtSendMode
  simulated: boolean
  network: typeof NETWORK
  asset: typeof ASSET
  walletId: string | null
  minAmount: string | null
  maxAmount: string | null
  simulatedBalance: string | null
  unavailableReason: UnavailableReason | null
}

export function usdtSendService(d: UsdtSendDeps) {
  const now = d.now ?? (() => new Date())
  const newId = d.newId ?? randomUUID
  const report = d.report ?? (() => undefined)
  const { store, provider } = d

  async function context(accountId: string) {
    const walletId = await d.usdtWalletOf(accountId)
    if (!walletId) return { ok: false as const, reason: "NO_USDT_WALLET" as const }
    const cap = await provider.capability(accountId)
    if (!cap.available) return { ok: false as const, reason: cap.reason }
    return { ok: true as const, walletId, cap }
  }

  async function capability(accountId: string): Promise<CapabilityView> {
    const base = { network: NETWORK, asset: ASSET }
    const ctx = await context(accountId)
    if (!ctx.ok)
      return {
        ...base,
        mode: "UNAVAILABLE",
        simulated: false,
        walletId: null,
        minAmount: null,
        maxAmount: null,
        simulatedBalance: null,
        unavailableReason: ctx.reason,
      }
    return {
      ...base,
      mode: provider.simulated ? "SIMULATED" : "LIVE",
      simulated: provider.simulated,
      walletId: ctx.walletId,
      minAmount: formatUsdtMicro(ctx.cap.minMicro),
      maxAmount: formatUsdtMicro(ctx.cap.maxMicro),
      simulatedBalance: provider.simulated
        ? formatUsdtMicro(
            await provider.balanceMicro({ accountId, walletId: ctx.walletId }),
          )
        : null,
      unavailableReason: null,
    }
  }

  async function createQuote(
    accountId: string,
    input: { walletId: string; address: string; amount: string },
  ): Promise<Quote> {
    const ctx = await context(accountId)
    if (!ctx.ok) throw new UsdtSendError("UNAVAILABLE")
    if (input.walletId !== ctx.walletId) throw new UsdtSendError("NOT_YOUR_WALLET")
    const address = parseEthereumAddress(input.address)
    if (!address) throw new UsdtSendError("INVALID_ADDRESS")
    const amount = parseUsdtMicro(input.amount)
    if (amount === undefined || amount <= 0n) throw new UsdtSendError("INVALID_AMOUNT")
    if (amount < ctx.cap.minMicro) throw new UsdtSendError("BELOW_MINIMUM")
    if (amount > ctx.cap.maxMicro) throw new UsdtSendError("ABOVE_MAXIMUM")
    await d.limit(accountId, "quote")

    let fee: bigint | undefined
    try {
      fee = await provider.quoteFee({
        walletId: ctx.walletId,
        address,
        amountMicro: amount,
      })
    } catch {
      fee = undefined
    }
    if (fee === undefined || fee < 0n) throw new UsdtSendError("FEE_QUOTE_UNAVAILABLE")
    const total = amount + fee
    const balance = await provider.balanceMicro({ accountId, walletId: ctx.walletId })
    if (balance < total) throw new UsdtSendError("INSUFFICIENT_BALANCE")

    const at = now()
    const quote: Quote = {
      id: newId(),
      accountId,
      walletId: ctx.walletId,
      simulated: provider.simulated,
      address,
      amountMicro: amount.toString(),
      feeMicro: fee.toString(),
      totalMicro: total.toString(),
      createdAt: at,
      expiresAt: new Date(at.getTime() + QUOTE_TTL_MS),
    }
    await store.insertQuote(quote)
    return quote
  }

  async function submit(
    accountId: string,
    input: { quoteId: string; idempotencyKey: string },
  ): Promise<Send> {
    if (!KEY.test(input.idempotencyKey))
      throw new UsdtSendError("INVALID_IDEMPOTENCY_KEY")

    // A repeat of an approval already stored never needs the provider to be
    // available: it is answered from the store (and read back if possible).
    const prior = await store.findSendByKey(accountId, input.idempotencyKey)
    if (prior) return replay(prior, input.quoteId)

    const ctx = await context(accountId)
    if (!ctx.ok) throw new UsdtSendError("UNAVAILABLE")
    const quote = await store.getQuote(accountId, input.quoteId)
    if (
      !quote ||
      quote.simulated !== provider.simulated ||
      quote.walletId !== ctx.walletId
    )
      throw new UsdtSendError("NOT_FOUND")
    const used = await store.findSendByQuote(quote.id)
    if (used) return refresh(used)
    async function replayOrRefuse(code: UsdtSendErrorCode): Promise<Send> {
      // Another request may have claimed the approval since our first reads.
      const byKey = await store.findSendByKey(accountId, input.idempotencyKey)
      if (byKey) return replay(byKey, input.quoteId)
      const byQuote = await store.findSendByQuote(input.quoteId)
      if (byQuote) return refresh(byQuote)
      throw new UsdtSendError(code)
    }
    if (now() >= quote.expiresAt) return replayOrRefuse("QUOTE_EXPIRED")
    await d.limit(accountId, "submit")

    // The simulated ledger reserves the balance in insertSend. A future live
    // adapter also needs a provider-backed hold before its capability can open.
    if (!provider.simulated) {
      const balance = await provider.balanceMicro({ accountId, walletId: quote.walletId })
      if (balance < BigInt(quote.totalMicro))
        return replayOrRefuse("INSUFFICIENT_BALANCE")
    }

    const at = now()
    const send: Send = {
      id: newId(),
      accountId,
      walletId: quote.walletId,
      simulated: quote.simulated,
      quoteId: quote.id,
      idempotencyKey: input.idempotencyKey,
      address: quote.address,
      amountMicro: quote.amountMicro,
      feeMicro: quote.feeMicro,
      totalMicro: quote.totalMicro,
      status: "SUBMITTING",
      createdAt: at,
      updatedAt: at,
    }
    const inserted = await store.insertSend(send)
    if (inserted !== "inserted")
      return replayOrRefuse(
        inserted === "insufficient_balance"
          ? "INSUFFICIENT_BALANCE"
          : "TEMPORARILY_UNAVAILABLE",
      )

    // The quote can expire during the limiter, balance read, or durable insert.
    // Only the winner can make the provider call. Its receipt records the local
    // expiry so every later approval replay returns the same outcome.
    if (now() >= quote.expiresAt) {
      const expired = await store.transition(send.id, ["SUBMITTING", "UNCERTAIN"], {
        status: "FAILED",
        failureReason: "QUOTE_EXPIRED",
      })
      return expired ?? reload(send)
    }

    let outcome: SubmitOutcome
    try {
      outcome = await provider.submit(send)
    } catch (error) {
      outcome = {
        kind: "unknown",
        detail: error instanceof Error ? error.name : "thrown",
      }
    }
    report("submit_outcome", { sendId: send.id, kind: outcome.kind })
    const patch = patchFor(outcome)
    // A reader may have moved this send to UNCERTAIN while the provider call
    // ran past SUBMIT_STALE_MS. A definitive answer (accepted or refused) for
    // this exact call still settles it; "unknown" never overrides UNCERTAIN,
    // and nothing overrides a terminal status.
    const from: UsdtSendStatus[] =
      outcome.kind === "unknown" ? ["SUBMITTING"] : ["SUBMITTING", "UNCERTAIN"]
    return (await store.transition(send.id, from, patch)) ?? reload(send)
  }

  function patchFor(outcome: SubmitOutcome): SendPatch {
    switch (outcome.kind) {
      case "accepted":
        return { ...fromProvider(outcome), checkedAt: now() }
      case "rejected":
        return { status: "FAILED", failureReason: "PROVIDER_REJECTED" }
      case "unknown":
        return { status: "UNCERTAIN" }
    }
  }

  function fromProvider(r: {
    transactionId: string
    status: ProviderSendStatus
    txHash?: string
  }): SendPatch {
    const status: UsdtSendStatus =
      r.status === "completed"
        ? "COMPLETED"
        : r.status === "failed"
          ? "FAILED"
          : "PENDING"
    return {
      status,
      providerTransactionId: r.transactionId,
      ...(r.txHash ? { txHash: r.txHash } : {}),
      ...(status === "FAILED" ? { failureReason: "PROVIDER_FAILED" } : {}),
    }
  }

  async function replay(prior: Send, quoteId: string) {
    if (prior.simulated !== provider.simulated) throw new UsdtSendError("NOT_FOUND")
    if (prior.quoteId !== quoteId) throw new UsdtSendError("IDEMPOTENCY_KEY_REUSED")
    return refresh(prior)
  }

  async function reload(send: Send) {
    return (await store.getSend(send.accountId, send.id)) ?? send
  }

  /** Brings a non-terminal send up to date. Never submits. */
  async function refresh(record: Send): Promise<Send> {
    let send = record
    if (TERMINAL.includes(send.status)) return send
    if (send.simulated !== provider.simulated) return send
    const at = now()
    if (send.status === "SUBMITTING") {
      if (at.getTime() - send.createdAt.getTime() < SUBMIT_STALE_MS) return send
      const moved = await store.transition(send.id, ["SUBMITTING"], {
        status: "UNCERTAIN",
      })
      if (!moved) return reload(send)
      report("submit_interrupted", { sendId: send.id })
      send = moved
    }
    if (send.checkedAt && at.getTime() - send.checkedAt.getTime() < RECHECK_MS)
      return send

    let read: ReadOutcome
    try {
      read = await provider.read(send)
    } catch {
      read = { kind: "unavailable" }
    }
    if (read.kind !== "found") {
      await store.touch(send.id, at)
      if (read.kind === "not_found" && send.providerTransactionId)
        report("accepted_send_not_found", { sendId: send.id })
      return reload(send)
    }
    if (send.providerTransactionId && read.transactionId !== send.providerTransactionId) {
      report("provider_transaction_mismatch", { sendId: send.id })
      await store.touch(send.id, at)
      return reload(send)
    }
    const patch = { ...fromProvider(read), checkedAt: at }
    // A PENDING send cannot go back to UNCERTAIN; a provider "pending" on an
    // UNCERTAIN send confirms the transfer exists.
    return (
      (await store.transition(send.id, ["PENDING", "UNCERTAIN"], patch)) ?? reload(send)
    )
  }

  async function get(accountId: string, id: string): Promise<Send> {
    const send = await store.getSend(accountId, id)
    if (!send || send.simulated !== provider.simulated)
      throw new UsdtSendError("NOT_FOUND")
    return refresh(send)
  }

  /**
   * Recovers this account's send for a quote. A send belonging to another
   * account, made in another simulation mode, or missing is indistinguishable
   * from absent: nothing about it (including its id) leaves this function.
   * Both checks happen before refresh so no provider read can cross the
   * boundary.
   */
  async function getByQuote(accountId: string, quoteId: string): Promise<Send> {
    const send = await store.findSendByQuote(quoteId)
    if (!send || send.accountId !== accountId || send.simulated !== provider.simulated)
      throw new UsdtSendError("NOT_FOUND")
    return refresh(send)
  }

  async function list(accountId: string, first = 20): Promise<Send[]> {
    const limit = Math.max(1, Math.min(MAX_LIST, Math.floor(first) || 20))
    const sends = await store.listSends(accountId, provider.simulated, limit)
    return Promise.all(sends.map(refresh))
  }

  return { capability, createQuote, submit, get, getByQuote, list, refresh }
}

export type UsdtSendService = ReturnType<typeof usdtSendService>

/**
 * What the customer-facing API may call. The live pilot exposes exactly this;
 * none of these reads moves money there.
 */
export type UsdtSendPublicService = Pick<
  UsdtSendService,
  "capability" | "createQuote" | "submit" | "get" | "getByQuote" | "list"
>

export const presentQuote = (q: Quote) => ({
  id: q.id,
  simulated: q.simulated,
  network: NETWORK,
  asset: ASSET,
  address: q.address,
  amount: formatUsdtMicro(BigInt(q.amountMicro)),
  fee: formatUsdtMicro(BigInt(q.feeMicro)),
  total: formatUsdtMicro(BigInt(q.totalMicro)),
  expiresAt: q.expiresAt.toISOString(),
})

/**
 * Every internal status maps to one value of the public enum, so nothing that
 * cannot serialize ever leaves the service:
 *   COLLECTING, COLLECTED, DISPATCHING → SUBMITTING
 *   REFUNDING → PENDING (REFUND_PENDING): not final; the customer's credit is
 *              not yet confirmed
 *   REFUNDED  → REFUNDED (terminal): the customer's credit of the total is
 *              confirmed; failureReason keeps why the transfer failed
 */
export function publicStatus(s: Pick<Send, "status" | "failureReason">): {
  status: PublicUsdtSendStatus
  failureReason: string | null
} {
  const reason = s.failureReason ?? null
  switch (s.status) {
    case "COLLECTING":
    case "COLLECTED":
    case "DISPATCHING":
      return { status: "SUBMITTING", failureReason: null }
    case "REFUNDING":
      return { status: "PENDING", failureReason: "REFUND_PENDING" }
    case "REFUNDED":
      return { status: "REFUNDED", failureReason: reason }
    case "SUBMITTING":
    case "PENDING":
    case "UNCERTAIN":
    case "COMPLETED":
    case "FAILED":
      return { status: s.status, failureReason: reason }
    default: {
      // An unknown stored value is shown as UNCERTAIN rather than breaking
      // serialization or claiming an outcome.
      const unknown: never = s.status
      void unknown
      return { status: "UNCERTAIN", failureReason: reason }
    }
  }
}

export const presentSend = (s: Send) => ({
  id: s.id,
  simulated: s.simulated,
  status: publicStatus(s).status,
  network: NETWORK,
  asset: ASSET,
  address: s.address,
  amount: formatUsdtMicro(BigInt(s.amountMicro)),
  fee: formatUsdtMicro(BigInt(s.feeMicro)),
  total: formatUsdtMicro(BigInt(s.totalMicro)),
  quoteId: s.quoteId,
  createdAt: s.createdAt.toISOString(),
  updatedAt: s.updatedAt.toISOString(),
  txHash: s.txHash ?? null,
  fundingDebitId: s.simulated ? null : s.live?.collect?.debitTransactionId ?? null,
  providerTransactionId: s.providerTransactionId ?? null,
  failureReason: publicStatus(s).failureReason,
})
