import { randomUUID } from "crypto"

import {
  formatUsdtMicro,
  parseEthereumAddress,
  parseUsdtMicro,
  readIbexCryptoSend,
} from "@domain/usdt-send"
import {
  FeeEstimateContract,
  fundedEvidenceOpen,
  FundedStageApproval,
  IBEX_FEE_ESTIMATE_CONTRACT,
  IBEX_SEND_FEE_CONTRACT,
  identifyDispatch,
  isWholeCents,
  liveApprovalDigest,
  LiveEvidence,
  mergeRecipientFacts,
  missingEvidence,
  openTransferLock,
  priceLiveQuote,
  proveRecipient,
  readDispatchFee,
  readIbexFeeEstimate,
  readInternalCredit,
  readInternalDebit,
  readInvoiceBeforePay,
  readInvoiceState,
  readRecipientFacts,
  recipientFields,
  RecipientFacts,
  selectDispatchCandidates,
  SendFeeContract,
  sha256Hex,
  showsChainActivity,
  SINGLE_TEST_PERMIT_ASSUMPTIONS,
  ProductionAcceptance,
  productionAccountDayKey,
  productionPilotDigest,
  productionPilotReserveKey,
  productionQuoteDigest,
} from "@domain/usdt-send/live"

import { ChainVerifier } from "./chain-proof"
import {
  ASSET,
  CapabilityView,
  LiveEvidenceEntry,
  LiveQuoteTerms,
  NETWORK,
  Quote,
  QUOTE_TTL_MS,
  RECHECK_MS,
  Send,
  UsdtSendError,
  UsdtSendErrorCode,
  UsdtSendPublicService,
  UsdtSendStatus,
} from "./send"

/**
 * Restricted live TEST pilot for outbound USDT (Ethereum ERC-20).
 *
 * Read-only quote (the quote-only stage, and a funded stage whose code gates
 * are closed): one IBEX send-info for the allowlisted address, IBEX's fee
 * estimate for the amount, F = ceil_cent(estimate + TEST margin), T = A + F.
 * Nothing is collected, dispatched or approved; such a quote is a preview and
 * can never be submitted.
 *
 *   funded: quote → (owner approves the exact transfer's digest) → submit:
 *     COLLECTING  customer wallet pays one fixed invoice of exactly T on the
 *                 dedicated clearing account (IBEX internal rail, USDT→USDT)
 *     COLLECTED   both legs proven: the customer's debit is exactly T with an
 *                 explicit zero fee, the clearing credit is exactly T, settled
 *     DISPATCHING one crypto send of exactly A from the clearing account to the
 *                 quote's own send-info
 *     PENDING → COMPLETED on a verified read-back (clearing account, type 10,
 *                 USDT, amount A) with recipient proof (send-info, address,
 *                 chain hash) and a finalized mainnet receipt crediting the
 *                 address with exactly A (chain-proof.ts)
 *   side states:
 *     UNCERTAIN (leg collect | dispatch): an outcome Flash could not prove.
 *                 Never paid again, never sent again, never refunded from it.
 *     FAILED      nothing moved from the customer (collection never happened)
 *     REFUNDING → REFUNDED  after two verified failed reads of the dispatch,
 *                 apart in time, with no sign of chain activity from any
 *                 source; REFUNDED only once the customer's credit of T is
 *                 confirmed
 *
 * Who moves money:
 *   - submit, by the request that inserted the send (collect, then dispatch);
 *   - advance (the leased server worker, live-worker.ts) and a signed
 *     webhook's reconciliation;
 *   - never a customer read: get, getByQuote, list and a repeated submit
 *     return the stored record and call no provider.
 *
 * Exactly-once and exclusion rules:
 *   - the send row is inserted (majority, unique quote, key, send-info,
 *     approval digest and open-transfer lock) before any money moves;
 *   - the open-transfer lock covers account, wallet, address and amount, so a
 *     matching transfer from another device or a fresh quote is refused until
 *     the first reaches a confirmed terminal state;
 *   - each pay is preceded by a compare-and-set of its leg's payStartedAt; the
 *     dispatch by the COLLECTED → DISPATCHING compare-and-set; none is retried.
 *
 * Funded capability stays locked unless the pilot is in the funded stage AND
 * every code-level evidence gate is open AND the executive approval is
 * recorded in code. Policy comes only from server configuration.
 */

export const LIVE_STALE_MS = 60_000
// After an invoice's own expiry, before its OPEN state is read as "unpaid".
export const INVOICE_GRACE_MS = 5 * 60_000
export const MAX_REFUND_ATTEMPTS = 3
// A second verified "failed" read at least this long after the first is
// required before a refund invoice is minted.
export const FAILED_CONFIRM_MS = 10 * 60_000
// The invoice must stay open at least this long after its pre-pay read.
export const PAY_EXPIRY_MARGIN_MS = 30_000
// Lost-dispatch recovery: at most one list poll per send per interval, a few
// pages of the clearing account, a few direct reads.
export const RECOVERY_POLL_MS = 5 * 60_000
export const RECOVERY_PAGES = 2
export const RECOVERY_PAGE_SIZE = 50
export const RECOVERY_MAX_DETAILS = 4
const KEY = /^[A-Za-z0-9_-]{16,128}$/
const MAX_LIST = 50
const TERMINAL: UsdtSendStatus[] = ["COMPLETED", "FAILED", "REFUNDED"]
const ALL: UsdtSendStatus[] = [
  "COLLECTING",
  "COLLECTED",
  "DISPATCHING",
  "PENDING",
  "UNCERTAIN",
  "COMPLETED",
  "FAILED",
  "REFUNDING",
  "REFUNDED",
]
const OPEN: UsdtSendStatus[] = ALL.filter((s) => !TERMINAL.includes(s))
/** The statuses the worker leases: every non-terminal one. */
export const LIVE_OPEN_STATUSES: readonly UsdtSendStatus[] = Object.freeze([...OPEN])

export type LivePilotPolicy = {
  stage: "quote-only" | "funded"
  evidence: LiveEvidence
  fundedApproval: FundedStageApproval | null
  /** Funded stage only. */
  clearingAccountId?: string
  marginMicro: bigint
  minMicro: bigint
  maxTotalMicro: bigint
  dailyMaxMicro: bigint
  /** Funded stage only. */
  clearingFloatMinMicro?: bigint
  accounts: Set<string>
  wallets: Set<string>
  /** Lower-case 0x addresses. */
  destinations: Set<string>
  approvedDigests: Set<string>
  killed: boolean
  /**
   * The owner's single-transfer TEST permit (live-config.ts). Opens exactly
   * one transfer's money path while the broad funded gates stay closed.
   */
  permit?: SingleTestPermit
  /**
   * Present only on a production policy (production-config.ts), never with a
   * TEST permit. The TEST gates (evidence, executive approval, permit) are
   * not read for it.
   */
  production?: ProductionPolicy
}

/**
 * Production deployment (USDT_SEND_MODE=production, IBEX production):
 *   private-quote  allowlisted accounts and destinations; previews only
 *                  (the LivePilotPolicy stage is "quote-only")
 *   pilot          one account, its one USDT wallet, one fresh destination,
 *                  1.00 net, at most 1.25 debited, one transfer ever
 *   general        any eligible customer wallet; per-account daily gross cap;
 *                  admits only once the completed pilot is proven
 *                  (production-admission.ts)
 *   recovery       not a deployment stage: the worker's and webhook's
 *                  read-back of sends already financed through the trusted
 *                  clearing account, whatever the configured mode
 *                  (resolveProductionRecovery). Admits and starts nothing.
 * The stage comes from configuration only; nothing escalates it.
 */
export type ProductionPolicy = Readonly<{
  stage: "private-quote" | "pilot" | "general" | "recovery"
  acceptance: ProductionAcceptance | null
  /** Pilot stage only. */
  pilot?: ProductionPilot
  /** General only: which durable rows prove the pilot. Absent: nothing admitted. */
  pilotEvidence?: PilotEvidence
  accountDailyCapMicro: bigint
}>

/**
 * The completed production pilot general admission rests on: the send row
 * (explicit identity) and the independent receive credit of its payout.
 */
export type PilotEvidence = Readonly<{
  accountId: string
  sendId: string
  /** The pilot sender's own USDT wallet, independently credited by the payout. */
  receiveWalletId: string
  /** That account's posted crypto receive of the payout. */
  receiveTransactionId: string
}>

export type ProductionPilot = Readonly<{
  id: string
  ref: string
  accountId: string
  walletId: string
  address: string
  amountMicro: bigint
  maxTotalMicro: bigint
  /** The exact total bound at deployment (after a private quote). Required. */
  boundTotalMicro: bigint
  clearingAccountId: string
  /** productionPilotDigest of the terms: the one-use key. */
  approvalDigest: string
  expiresAt: Date
}>

export type SingleTestPermit = Readonly<{
  id: string
  ref: string
  accountId: string
  walletId: string
  address: string
  amountMicro: bigint
  totalMicro: bigint
  clearingAccountId: string
  approvalDigest: string
  expiresAt: Date
}>

export type PayReply = { transaction?: unknown }
export type DispatchOutcome =
  | { kind: "accepted"; transactionId: string }
  | { kind: "unknown"; detail: string }

export interface LiveIbexPort {
  createSendInfo(a: { name: string; address: string }): Promise<{ id: string } | Error>
  /**
   * The exact bytes of GET /crypto/send/infos/{id}/fee for the amount. Throws
   * when unavailable.
   */
  feeEstimate(a: { sendInfoId: string; amountMicro: bigint }): Promise<Uint8Array>
  balanceMicro(accountId: string): Promise<bigint>
  /** `transactionId`: the issuer's invoice transaction the mint answered. */
  mintInvoice(a: {
    accountId: string
    amountMicro: bigint
    memo: string
  }): Promise<{ hash: string; bolt11: string; transactionId?: string } | Error>
  markInternal(a: {
    hash: string
    senderWalletId: string
    recipientWalletId: string
  }): Promise<true | Error>
  /** One provider call. Rejects on any error; the caller never retries. */
  payInvoice(a: { fromAccountId: string; bolt11: string }): Promise<PayReply>
  /** null when IBEX answers 404. Rejects when unavailable. */
  invoiceFromHash(hash: string): Promise<unknown | null>
  transactionDetails(id: string): Promise<unknown | null>
  /** The payer's own debit row for this hash, or null. */
  findPayerDebit(a: { accountId: string; hash: string }): Promise<unknown | null>
  sendCrypto(a: {
    fromAccountId: string
    sendInfoId: string
    amountMicro: bigint
  }): Promise<DispatchOutcome>
  /** undefined when IBEX answers 404. Rejects when unavailable. */
  getCryptoSendTransaction(id: string): Promise<unknown | undefined>
  /**
   * One page of an account's transactions, as IBEX lists them (newest
   * settled first). Rejects when unavailable.
   */
  listAccountTransactions(a: {
    accountId: string
    page: number
    limit: number
  }): Promise<unknown>
}

export type LiveGuard = {
  from: UsdtSendStatus[]
  /** Dotted paths that must be unset (null or missing). */
  absent?: string[]
  /** Dotted paths that must equal the value. */
  equals?: Record<string, string>
}

export interface LiveSendStore {
  insertQuote(q: Quote): Promise<void>
  getQuote(accountId: string, id: string): Promise<Quote | null>
  /**
   * "duplicate" on (account, key), quote, send-info or approval digest;
   * "open_transfer" when another send holds the same open-transfer lock.
   */
  insertSend(s: Send): Promise<"inserted" | "duplicate" | "open_transfer">
  findSendByKey(accountId: string, key: string): Promise<Send | null>
  findSendByQuote(quoteId: string): Promise<Send | null>
  findSendBySendInfo(sendInfoId: string): Promise<Send | null>
  /** The send that holds this open-transfer lock, if any. */
  findOpenTransfer(lock: string): Promise<Send | null>
  getSend(accountId: string, id: string): Promise<Send | null>
  listSends(accountId: string, simulated: boolean, limit: number): Promise<Send[]>
  /** Compare-and-set (majority write). Null when the guard no longer holds. */
  update(
    id: string,
    guard: LiveGuard,
    set: Record<string, unknown>,
    evidence?: LiveEvidenceEntry[],
  ): Promise<Send | null>
  touch(id: string, at: Date): Promise<void>
  /** Atomically adds `micro` to the day's total unless it would pass `capMicro`. */
  reserveDaily(day: string, micro: bigint, capMicro: bigint): Promise<boolean>
  /**
   * Whether any live send, in any state, already went to this address.
   * Required by the production pilot (fresh destination); absent: refused.
   */
  hasSendToAddress?(address: string): Promise<boolean>
  /**
   * Worker lease. Atomically leases up to `limit` open live sends whose lease
   * is free or expired and whose last check is at or before `dueBefore`,
   * least recently checked first (never checked first).
   */
  claimDue(a: {
    now: Date
    lease: string
    leaseMs: number
    dueBefore: Date
    limit: number
  }): Promise<Send[]>
  /** Frees the lease if this holder still has it. */
  release(id: string, lease: string): Promise<void>
}

export type LiveSendDeps = {
  store: LiveSendStore
  ibex: LiveIbexPort
  policy: LivePilotPolicy
  usdtWalletOf(accountId: string): Promise<string | undefined>
  limit(accountId: string, op: "quote" | "submit"): Promise<void>
  /** Send guard and wallet policy. Throws UsdtSendError when refused. */
  authorize(accountId: string, walletId: string, totalMicro: bigint): Promise<void>
  /**
   * Production only: the account is active and the wallet is its own USDT
   * checking wallet in this Flash production IBEX organization. Absent on a
   * production policy: nothing is quoted.
   */
  eligibleWallet?(accountId: string, walletId: string): Promise<boolean>
  /**
   * Production pilot and general: whether this deployment may admit a new
   * funded quote or submit now (productionAdmitted). Absent, false or
   * throwing: nothing is admitted. Never consulted by reads, the worker or
   * webhooks.
   */
  productionAdmission?: () => Promise<boolean>
  now?: () => Date
  newId?: () => string
  report?: (event: string, data: Record<string, unknown>) => void
  contracts?: { feeEstimate: FeeEstimateContract | null; sendFee: SendFeeContract | null }
  /**
   * Read-only on-chain proof of the recipient credit (chain-proof.ts). Unset:
   * no send can complete; a completed IBEX read stays PENDING.
   */
  chain?: ChainVerifier
}

export type HubSignalInput = {
  transactionId: string
  sendInfoId: string
  webhookId?: string
  /** Recipient facts named by the signed body. */
  facts?: RecipientFacts
}

const json = (v: unknown) => {
  try {
    return JSON.stringify(v) ?? "undefined"
  } catch {
    return "unserializable"
  }
}

/** Whether this policy may move money at all. */
export const liveFundedOpen = (p: LivePilotPolicy) =>
  !p.production &&
  p.stage === "funded" &&
  fundedEvidenceOpen(p.evidence) &&
  p.fundedApproval !== null &&
  !!p.clearingAccountId &&
  p.clearingFloatMinMicro !== undefined

/**
 * Production: the pilot (for its one transfer) or general, with the
 * executive's acceptance recorded in code, a clearing account and reserve.
 * Never a TEST permit beside it.
 */
export const productionMovesMoney = (p: LivePilotPolicy) => {
  const prod = p.production
  if (!prod || p.permit || prod.acceptance === null || p.stage !== "funded") return false
  if (!p.clearingAccountId || p.clearingFloatMinMicro === undefined) return false
  if (prod.stage === "general") return !prod.pilot
  return (
    prod.stage === "pilot" &&
    !!prod.pilot &&
    prod.pilot.clearingAccountId === p.clearingAccountId
  )
}

/**
 * Whether this policy may move money for some send: the broad funded gates,
 * or a single-transfer permit (only for that one transfer; see
 * usdtLiveSendService), or a production pilot or general stage. Wiring
 * (worker, chain verifier) keys off this.
 */
export const livePilotMovesMoney = (p: LivePilotPolicy) =>
  p.production
    ? productionMovesMoney(p)
    : liveFundedOpen(p) ||
      (p.stage === "funded" &&
        !!p.permit &&
        p.clearingAccountId === p.permit.clearingAccountId &&
        p.clearingFloatMinMicro !== undefined)

/**
 * Whether this policy reconciles sends in the background (worker, chain
 * verifier, webhook read-back). TEST: only while it moves money. Production:
 * also with no payment authority at all, as long as it names the trusted
 * clearing account; such a policy only reads back and settles legs already
 * started (see readCovers/payCovers in usdtLiveSendService).
 */
export const liveReconciles = (p: LivePilotPolicy) =>
  livePilotMovesMoney(p) || (!!p.production && !!p.clearingAccountId)

type ProductionRow = {
  accountId: string
  walletId: string
  address: string
  amountMicro: string
  totalMicro: string
  live?: LiveQuoteTerms
}

/**
 * The approval digest a production quote or send must carry, recomputed from
 * its own stored terms; undefined when they do not form one. A pilot row must
 * carry its bound total, be exactly it, and stay within its ceiling.
 */
export function productionDigestOf(
  s: ProductionRow,
  quoteId: string,
): string | undefined {
  const l = s.live
  if (l?.environment !== "production" || !l.production || !l.clearingAccountId) return
  if (l.production.stage === "general")
    return productionQuoteDigest({
      quoteId,
      accountId: s.accountId,
      walletId: s.walletId,
      address: s.address,
      amountMicro: s.amountMicro,
      totalMicro: s.totalMicro,
      clearingAccountId: l.clearingAccountId,
    })
  if (l.production.stage !== "pilot" || !l.production.maxTotalMicro) return
  const bound = l.production.boundTotalMicro
  if (!bound || bound !== s.totalMicro) return
  if (BigInt(s.totalMicro) > BigInt(l.production.maxTotalMicro)) return
  return productionPilotDigest({
    accountId: s.accountId,
    walletId: s.walletId,
    address: s.address,
    amountMicro: s.amountMicro,
    maxTotalMicro: l.production.maxTotalMicro,
    boundTotalMicro: bound,
    clearingAccountId: l.clearingAccountId,
  })
}

/** Whether a stored send's approval digest matches its own terms (TEST or production). */
export function storedApprovalMatches(s: Send): boolean {
  const l = s.live
  if (!l?.approvalDigest || !l.clearingAccountId) return false
  if (l.environment === "production")
    return productionDigestOf(s, s.quoteId) === l.approvalDigest
  return (
    liveApprovalDigest({ ...s, clearingAccountId: l.clearingAccountId }) ===
    l.approvalDigest
  )
}

export function usdtLiveSendService(d: LiveSendDeps) {
  const now = d.now ?? (() => new Date())
  const newId = d.newId ?? randomUUID
  const report = d.report ?? (() => undefined)
  const contracts = d.contracts ?? {
    feeEstimate: IBEX_FEE_ESTIMATE_CONTRACT,
    sendFee: IBEX_SEND_FEE_CONTRACT,
  }
  const { store, ibex, policy: p } = d
  const funded = () => liveFundedOpen(p)
  // Single-transfer permit: used only while the broad gates are closed.
  const permit =
    !p.production && !funded() && livePilotMovesMoney(p) ? p.permit : undefined

  // --- production (p.production; independent of every TEST gate) ----------
  const prod = p.production
  const prodOpen = productionMovesMoney(p)
  const pilot = prodOpen && prod?.stage === "pilot" ? prod.pilot : undefined
  const general = prodOpen && prod?.stage === "general"
  /** New quotes and collection in production: open, not killed, pilot unexpired. */
  const productionLive = () =>
    prodOpen && !p.killed && (!pilot || now() < pilot.expiresAt)
  /** Rows of the other environment are never moved, listed or read here. */
  const mine = (s: { live?: LiveQuoteTerms }) =>
    (s.live?.environment === "production") === !!prod
  /**
   * A production send this policy may carry forward. Its approval digest must
   * be recomputed from its own stored terms. The pilot stage carries only the
   * pilot's one transfer (also after expiry); general carries every
   * self-consistent production send, the earlier pilot included.
   */
  const productionCoversSend = (s: Send) => {
    if (!prodOpen || !s.live || s.live.environment !== "production") return false
    if (s.live.clearingAccountId !== p.clearingAccountId) return false
    const digest = productionDigestOf(s, s.quoteId)
    if (!digest || digest !== s.live.approvalDigest) return false
    if (pilot)
      return (
        s.live.production?.stage === "pilot" &&
        digest === pilot.approvalDigest &&
        s.accountId === pilot.accountId &&
        s.walletId === pilot.walletId &&
        s.address === pilot.address &&
        BigInt(s.amountMicro) === pilot.amountMicro
      )
    return general
  }
  /** New collection under the permit stops at its expiry. */
  const permitLive = () => !!permit && !p.killed && now() < permit.expiresAt
  /** Whether these exact terms are the permitted transfer. */
  const permitCovers = (t: {
    accountId: string
    walletId: string
    address: string
    amountMicro: string
    totalMicro: string
    clearingAccountId?: string
  }) =>
    !!permit &&
    t.accountId === permit.accountId &&
    t.walletId === permit.walletId &&
    t.address.toLowerCase() === permit.address &&
    t.amountMicro === permit.amountMicro.toString() &&
    t.totalMicro === permit.totalMicro.toString() &&
    t.clearingAccountId === permit.clearingAccountId &&
    liveApprovalDigest({ ...t, clearingAccountId: permit.clearingAccountId }) ===
      permit.approvalDigest
  /**
   * The one send the permit may carry forward (to completion, recovery or
   * refund, also after expiry): inserted under this permit, for its exact
   * terms. Every other row stays held.
   */
  const permitCoversSend = (s: Send) =>
    !!permit &&
    s.live?.permitId === permit.id &&
    s.live.approvalDigest === permit.approvalDigest &&
    permitCovers({ ...s, clearingAccountId: s.live.clearingAccountId })
  const fundedFor = (s: Send) =>
    prod
      ? productionCoversSend(s)
      : s.live?.environment !== "production" && (funded() || permitCoversSend(s))
  /**
   * Payment authority: this policy may start new money movement for the send
   * (its payout, a refund mint or pay). Never while killed, never under a
   * recovery-only policy.
   */
  const payCovers = (s: Send) => !p.killed && fundedFor(s)
  /**
   * Read-back authority: this policy may read the provider for the send and
   * record outcomes of legs already started (and close a collection that
   * never started). Production: any self-consistent production row financed
   * through the trusted clearing account, whatever the stage, admission,
   * expiry or kill switch. TEST: unchanged, as funded.
   */
  const readCovers = (s: Send) =>
    prod
      ? !!p.clearingAccountId &&
        s.live?.environment === "production" &&
        s.live.clearingAccountId === p.clearingAccountId &&
        storedApprovalMatches(s)
      : fundedFor(s)
  /** Production pilot/general admission now (never for reads or recovery). */
  const admitted = async () => {
    if (!d.productionAdmission) return false
    try {
      return (await d.productionAdmission()) === true
    } catch {
      return false
    }
  }
  /** The clearing account, for money paths only (funded() holds there). */
  const clearingId = (): string => {
    if (!p.clearingAccountId) throw new UsdtSendError("UNAVAILABLE")
    return p.clearingAccountId
  }
  const ev = (kind: string, extra: Omit<LiveEvidenceEntry, "at" | "kind"> = {}) => ({
    at: now(),
    kind,
    ...extra,
  })
  const age = (from: Date | undefined | null) =>
    from ? now().getTime() - from.getTime() : 0
  const fail = (c: UsdtSendErrorCode): never => {
    throw new UsdtSendError(c)
  }

  /**
   * Every state change goes through here. A confirmed terminal status clears
   * the open-transfer lock in the same compare-and-set; nothing else does.
   */
  function cas(
    id: string,
    guard: LiveGuard,
    set: Record<string, unknown>,
    evidence?: LiveEvidenceEntry[],
  ) {
    const terminal =
      typeof set.status === "string" && TERMINAL.includes(set.status as UsdtSendStatus)
    return store.update(
      id,
      guard,
      terminal ? { ...set, "live.openLock": null } : set,
      evidence,
    )
  }

  async function context(accountId: string) {
    // General production opens every eligible account; every other scope is
    // an exact allowlist (the pilot's: its one account and wallet).
    // Production private quotes take the allowlisted account's own resolved
    // USDT wallet (no wallet list to configure).
    const open = prod?.stage === "general"
    const ownWallet = open || prod?.stage === "private-quote"
    if (p.killed || (!open && !p.accounts.has(accountId)))
      return { ok: false as const, reason: "DISABLED" as const }
    const walletId = await d.usdtWalletOf(accountId)
    if (!walletId) return { ok: false as const, reason: "NO_USDT_WALLET" as const }
    if ((!ownWallet && !p.wallets.has(walletId)) || walletId === p.clearingAccountId)
      return { ok: false as const, reason: "DISABLED" as const }
    if (prod && !(d.eligibleWallet && (await d.eligibleWallet(accountId, walletId))))
      return { ok: false as const, reason: "DISABLED" as const }
    // A funded production stage admits only on verified evidence (general:
    // the proven pilot; both: a clearing account that is no customer wallet).
    if (prodOpen && !(await admitted())) {
      report("production_not_admitted", { stage: prod?.stage })
      return { ok: false as const, reason: "DISABLED" as const }
    }
    return { ok: true as const, walletId }
  }

  /** Production pilot: the destination has never received a Flash live send. */
  async function freshDestination(address: string) {
    if (!store.hasSendToAddress) return false
    return !(await store.hasSendToAddress(address))
  }

  async function capability(accountId: string): Promise<CapabilityView> {
    const base = {
      network: NETWORK,
      asset: ASSET,
      simulated: false,
      simulatedBalance: null,
    }
    const ctx = await context(accountId)
    if (!ctx.ok)
      return {
        ...base,
        mode: "UNAVAILABLE",
        walletId: null,
        minAmount: null,
        maxAmount: null,
        unavailableReason: ctx.reason,
      }
    return {
      ...base,
      mode: "LIVE",
      walletId: ctx.walletId,
      minAmount: formatUsdtMicro(p.minMicro),
      maxAmount: formatUsdtMicro(p.maxTotalMicro),
      unavailableReason:
        funded() || permitLive() || productionLive()
          ? null
          : p.stage === "quote-only"
            ? "QUOTE_ONLY"
            : "PROVIDER_CONTRACT_UNVERIFIED",
    }
  }

  async function createQuote(
    accountId: string,
    input: { walletId: string; address: string; amount: string },
  ): Promise<Quote> {
    const ctx = await context(accountId)
    if (!ctx.ok) return fail("UNAVAILABLE")
    if (input.walletId !== ctx.walletId) fail("NOT_YOUR_WALLET")
    const address = parseEthereumAddress(input.address)
    if (!address) return fail("INVALID_ADDRESS")
    // General production takes any valid address; every other scope only
    // its allowlisted ones (the pilot's: its one fresh destination).
    if (prod?.stage !== "general" && !p.destinations.has(address)) {
      report("destination_not_allowlisted", { accountId })
      fail("UNAVAILABLE")
    }
    const amount = parseUsdtMicro(input.amount)
    if (amount === undefined || amount <= 0n || !isWholeCents(amount))
      return fail("INVALID_AMOUNT")
    if (amount < p.minMicro) fail("BELOW_MINIMUM")
    if (amount > p.maxTotalMicro) fail("ABOVE_MAXIMUM")
    if (prod && prodOpen && !productionLive()) {
      report("production_closed", { stage: prod.stage })
      fail("UNAVAILABLE")
    }
    if (pilot) {
      if (amount !== pilot.amountMicro) {
        report("pilot_terms_refused", { pilotId: pilot.id, term: "amount" })
        fail("UNAVAILABLE")
      }
      if (!(await freshDestination(address))) {
        report("pilot_destination_not_fresh", { pilotId: pilot.id })
        fail("UNAVAILABLE")
      }
    }
    if (permit) {
      // Under a permit the only quote is the permitted transfer, before expiry.
      if (!permitLive()) {
        report("permit_expired", { permitId: permit.id })
        fail("UNAVAILABLE")
      }
      if (amount !== permit.amountMicro) {
        report("permit_terms_refused", { permitId: permit.id, term: "amount" })
        fail("UNAVAILABLE")
      }
    }
    await d.limit(accountId, "quote")

    const id = newId()
    let sendInfoId: string
    let bytes: unknown
    try {
      const info = await ibex.createSendInfo({ name: `flash-usdt-send-${id}`, address })
      if (info instanceof Error) throw info
      sendInfoId = info.id
      bytes = await ibex.feeEstimate({ sendInfoId, amountMicro: amount })
    } catch {
      return fail("FEE_QUOTE_UNAVAILABLE")
    }
    if (!(bytes instanceof Uint8Array)) return fail("FEE_QUOTE_UNAVAILABLE")
    const estimate = readIbexFeeEstimate(bytes, contracts.feeEstimate)
    if (!estimate.ok) {
      // The exact bytes' hash and text are what the fee contract is read from.
      report("fee_estimate_unrecognized", {
        quoteId: id,
        sendInfoId,
        reason: estimate.reason,
        sha256: estimate.sha256,
        body: estimate.body,
      })
      return fail("FEE_QUOTE_UNAVAILABLE")
    }
    const price = priceLiveQuote({
      amountMicro: amount,
      estimate: estimate.estimate,
      marginMicro: p.marginMicro,
    })
    if (typeof price === "string") return fail("INVALID_AMOUNT")
    if (price.totalMicro > p.maxTotalMicro) {
      if (prod)
        report("above_threshold_refused", {
          quoteId: id,
          totalMicro: price.totalMicro.toString(),
          maxTotalMicro: p.maxTotalMicro.toString(),
        })
      fail("ABOVE_MAXIMUM")
    }
    if (pilot && price.totalMicro !== pilot.boundTotalMicro) {
      // The pilot's total is bound at deployment: only a fresh quote on
      // exactly those terms can be approved. The fee moved; nothing is offered.
      report("pilot_terms_refused", {
        pilotId: pilot.id,
        term: "total",
        totalMicro: price.totalMicro.toString(),
      })
      fail("UNAVAILABLE")
    }
    if (
      permit &&
      !permitCovers({
        accountId,
        walletId: ctx.walletId,
        address,
        amountMicro: price.amountMicro.toString(),
        totalMicro: price.totalMicro.toString(),
        clearingAccountId: p.clearingAccountId,
      })
    ) {
      // The fee moved, or any other term differs from what the owner approved.
      report("permit_terms_refused", {
        permitId: permit.id,
        term: "total",
        totalMicro: price.totalMicro.toString(),
      })
      fail("UNAVAILABLE")
    }
    let balance: bigint
    try {
      balance = await ibex.balanceMicro(ctx.walletId)
    } catch {
      return fail("TEMPORARILY_UNAVAILABLE")
    }
    if (balance < price.totalMicro) fail("INSUFFICIENT_BALANCE")

    const at = now()
    const isFunded = prod ? prodOpen : funded() || !!permit
    const amountMicro = price.amountMicro.toString()
    const totalMicro = price.totalMicro.toString()
    const live: LiveQuoteTerms = {
      stage: isFunded ? "funded" : "quote-only",
      sendInfoId,
      estimateMicro: price.estimateMicro.toString(),
      estimateText: estimate.text,
      estimateCurrencyId: estimate.currencyId,
      estimateSha256: estimate.sha256,
      estimateBody: estimate.body,
      marginMicro: price.marginMicro.toString(),
    }
    if (prod) {
      live.environment = "production"
      live.production = {
        stage: pilot ? "pilot" : general ? "general" : "private-quote",
        ...(pilot
          ? {
              maxTotalMicro: pilot.maxTotalMicro.toString(),
              boundTotalMicro: pilot.boundTotalMicro.toString(),
            }
          : {}),
        ...(isFunded && prod.acceptance ? { acceptanceRef: prod.acceptance.ref } : {}),
      }
    }
    if (isFunded) {
      live.clearingAccountId = clearingId()
      const terms = {
        accountId,
        walletId: ctx.walletId,
        address,
        amountMicro,
        totalMicro,
        live,
      }
      live.approvalDigest = prod
        ? productionDigestOf(terms, id)
        : liveApprovalDigest({ ...terms, clearingAccountId: live.clearingAccountId })
      if (
        prod &&
        (!live.approvalDigest || (pilot && live.approvalDigest !== pilot.approvalDigest))
      ) {
        report("pilot_terms_refused", { quoteId: id, term: "digest" })
        fail("UNAVAILABLE")
      }
      if (permit) live.permitId = permit.id
      if (pilot) live.permitId = pilot.id
    }
    const quote: Quote = {
      id,
      accountId,
      walletId: ctx.walletId,
      simulated: false,
      address,
      amountMicro,
      feeMicro: price.feeMicro.toString(),
      totalMicro,
      createdAt: at,
      expiresAt: new Date(at.getTime() + QUOTE_TTL_MS),
      live,
    }
    await store.insertQuote(quote)
    // The exact terms, and the evidence behind the fee.
    report("live_quote", {
      quoteId: id,
      stage: live.stage,
      approvalDigest: live.approvalDigest ?? null,
      amountMicro,
      feeMicro: quote.feeMicro,
      totalMicro,
      estimateText: live.estimateText,
      estimateMicro: live.estimateMicro,
      marginMicro: live.marginMicro,
      estimateSha256: live.estimateSha256,
    })
    return quote
  }

  async function submit(
    accountId: string,
    input: { quoteId: string; idempotencyKey: string },
  ): Promise<Send> {
    if (!KEY.test(input.idempotencyKey)) fail("INVALID_IDEMPOTENCY_KEY")
    const prior = await store.findSendByKey(accountId, input.idempotencyKey)
    if (prior) return replay(prior, input.quoteId)

    const ctx = await context(accountId)
    if (!ctx.ok) return fail("UNAVAILABLE")
    const quote = await store.getQuote(accountId, input.quoteId)
    if (!quote || !quote.live || quote.simulated || quote.walletId !== ctx.walletId)
      return fail("NOT_FOUND")
    // A repeat answers from the store; it never moves money.
    const used = await store.findSendByQuote(quote.id)
    if (used) return used

    async function replayOrRefuse(c: UsdtSendErrorCode): Promise<Send> {
      const byKey = await store.findSendByKey(accountId, input.idempotencyKey)
      if (byKey) return replay(byKey, input.quoteId)
      const byQuote = await store.findSendByQuote(input.quoteId)
      if (byQuote) return byQuote
      return fail(c)
    }

    if (prod ? !prodOpen : !funded() && !permit) {
      report("funded_locked", {
        quoteId: quote.id,
        stage: p.stage,
        ...(prod
          ? { production: prod.stage, acceptance: prod.acceptance !== null }
          : {
              missing: missingEvidence(p.evidence),
              executiveApproval: p.fundedApproval !== null,
            }),
      })
      return replayOrRefuse("UNAVAILABLE")
    }
    const live = quote.live
    const clearing = clearingId()
    // A quote priced by the other environment is never approved here.
    if (!mine(quote)) {
      report("environment_mismatch", { quoteId: quote.id })
      return replayOrRefuse("UNAVAILABLE")
    }
    // A preview priced while funding was locked can never be authorized later.
    if (live.stage !== "funded" || !live.approvalDigest) {
      report("preview_quote_refused", { quoteId: quote.id })
      return replayOrRefuse("UNAVAILABLE")
    }
    if (prod) {
      // Only a fresh quote priced in this very stage (and, for the pilot,
      // under this deployment's pilot, on its exact terms), while it is open.
      if (!productionLive()) {
        report("production_closed", { quoteId: quote.id, stage: prod.stage })
        return replayOrRefuse("UNAVAILABLE")
      }
      if (
        live.production?.stage !== prod.stage ||
        (pilot &&
          (live.permitId !== pilot.id ||
            live.approvalDigest !== pilot.approvalDigest ||
            quote.accountId !== pilot.accountId ||
            quote.walletId !== pilot.walletId ||
            quote.address !== pilot.address ||
            BigInt(quote.amountMicro) !== pilot.amountMicro ||
            BigInt(quote.totalMicro) > pilot.maxTotalMicro ||
            BigInt(quote.totalMicro) !== pilot.boundTotalMicro ||
            live.production?.boundTotalMicro !== pilot.boundTotalMicro.toString()))
      ) {
        report("pilot_terms_refused", { quoteId: quote.id, stage: prod.stage })
        return replayOrRefuse("UNAVAILABLE")
      }
      if (pilot && !(await freshDestination(quote.address))) {
        report("pilot_destination_not_fresh", { quoteId: quote.id })
        return replayOrRefuse("UNAVAILABLE")
      }
    }
    if (permit) {
      // Only a quote priced under this very permit, for its exact terms, and
      // only before the permit expires.
      if (
        live.permitId !== permit.id ||
        !permitCovers({ ...quote, clearingAccountId: live.clearingAccountId })
      ) {
        report("permit_terms_refused", { quoteId: quote.id, permitId: permit.id })
        return replayOrRefuse("UNAVAILABLE")
      }
      if (!permitLive()) {
        report("permit_expired", { quoteId: quote.id, permitId: permit.id })
        return replayOrRefuse("UNAVAILABLE")
      }
    }
    if (now() >= quote.expiresAt) return replayOrRefuse("QUOTE_EXPIRED")
    if (
      live.clearingAccountId !== clearing ||
      (!general && !p.destinations.has(quote.address))
    )
      return replayOrRefuse("UNAVAILABLE")
    // TEST: the owner's approval of the exact transfer, listed in config.
    // Production: the digest recomputed from the quote's own terms (the
    // pilot's is its one-use key); the customer's submit approves the quote.
    const digest = prod
      ? productionDigestOf(quote, quote.id)
      : liveApprovalDigest({
          accountId,
          walletId: quote.walletId,
          address: quote.address,
          amountMicro: quote.amountMicro,
          totalMicro: quote.totalMicro,
          clearingAccountId: clearing,
        })
    if (
      !digest ||
      digest !== live.approvalDigest ||
      (!prod && !p.approvedDigests.has(digest))
    ) {
      report("approval_missing", { quoteId: quote.id, approvalDigest: digest ?? null })
      return replayOrRefuse("UNAVAILABLE")
    }
    const lock = openTransferLock({
      accountId,
      walletId: quote.walletId,
      address: quote.address,
      amountMicro: quote.amountMicro,
    })
    const open = await store.findOpenTransfer(lock)
    if (open) {
      report("open_transfer_refused", { quoteId: quote.id, openSendId: open.id })
      return replayOrRefuse("TRANSFER_IN_PROGRESS")
    }
    const total = BigInt(quote.totalMicro)
    if (total > p.maxTotalMicro) return replayOrRefuse("ABOVE_MAXIMUM")
    await d.limit(accountId, "submit")
    await d.authorize(accountId, quote.walletId, total)
    let balance: bigint
    try {
      balance = await ibex.balanceMicro(quote.walletId)
    } catch {
      return replayOrRefuse("TEMPORARILY_UNAVAILABLE")
    }
    // A pre-check only. IBEX's own debit of the fixed invoice is the hold.
    if (balance < total) return replayOrRefuse("INSUFFICIENT_BALANCE")
    if (prod) {
      // Flash absorbs any fee overrun from the clearing account: its reserve
      // above A is verified before the customer is debited (and again at
      // dispatch).
      let float: bigint
      try {
        float = await ibex.balanceMicro(clearing)
      } catch {
        return replayOrRefuse("TEMPORARILY_UNAVAILABLE")
      }
      if (float < BigInt(quote.amountMicro) + (p.clearingFloatMinMicro ?? 0n)) {
        report("clearing_reserve_low", { quoteId: quote.id })
        return replayOrRefuse("TEMPORARILY_UNAVAILABLE")
      }
    }
    // Reserved before the insert, so a cap is never enforced after a debit.
    // A refused duplicate leaves its reservation in place (conservative).
    // Production: the pilot's lifetime total (its one bound T: room for
    // exactly one authorization), or the account's UTC-day gross cap (fees
    // included); TEST: the pilot-wide day.
    const [reserveKey, reserveCap] = pilot
      ? [productionPilotReserveKey(pilot.approvalDigest), pilot.boundTotalMicro]
      : prod
        ? [productionAccountDayKey(accountId, now()), prod.accountDailyCapMicro]
        : [now().toISOString().slice(0, 10), p.dailyMaxMicro]
    if (!(await store.reserveDaily(reserveKey, total, reserveCap))) {
      if (prod) report("cap_refused", { quoteId: quote.id, key: reserveKey })
      return replayOrRefuse("ABOVE_MAXIMUM")
    }

    const at = now()
    const send: Send = {
      id: newId(),
      accountId,
      walletId: quote.walletId,
      simulated: false,
      quoteId: quote.id,
      idempotencyKey: input.idempotencyKey,
      address: quote.address,
      amountMicro: quote.amountMicro,
      feeMicro: quote.feeMicro,
      totalMicro: quote.totalMicro,
      status: "COLLECTING",
      createdAt: at,
      updatedAt: at,
      live: {
        ...live,
        openLock: lock,
        evidence: [
          ev("approved", {
            sha256: digest,
            // Under a permit: which one, and the assumption it runs on (not proof).
            ...(permit
              ? {
                  ref: permit.id,
                  detail: `single_test_permit ${permit.ref}; internal_fee_zero ${SINGLE_TEST_PERMIT_ASSUMPTIONS.internalFeeZero}`,
                }
              : {}),
            // Production: who approved what, and the acceptance it runs on.
            ...(prod
              ? {
                  ref: pilot ? pilot.id : quote.id,
                  detail: `production_${prod.stage}${pilot ? ` ${pilot.ref}` : ""}; customer_approved_quote ${quote.id}; acceptance ${prod.acceptance?.scope} ${prod.acceptance?.acceptedOn}`,
                }
              : {}),
          }),
        ],
      },
    }
    const inserted = await store.insertSend(send)
    if (inserted === "open_transfer") {
      report("open_transfer_refused", { quoteId: quote.id })
      return replayOrRefuse("TRANSFER_IN_PROGRESS")
    }
    if (inserted !== "inserted") {
      report("approval_already_used", { quoteId: quote.id, approvalDigest: digest })
      return replayOrRefuse("UNAVAILABLE")
    }
    if (
      now() >= quote.expiresAt ||
      (permit && !permitLive()) ||
      (prod && !productionLive())
    )
      return (
        (await cas(
          send.id,
          { from: ["COLLECTING"], absent: ["live.collect"] },
          {
            status: "FAILED",
            failureReason: now() >= quote.expiresAt ? "QUOTE_EXPIRED" : "PERMIT_EXPIRED",
          },
        )) ?? reload(send)
      )
    const collected = await startCollect(send)
    return collected.status === "COLLECTED" ? dispatch(collected) : collected
  }

  // --- collection -----------------------------------------------------------

  async function notStarted(send: Send, reason: string): Promise<Send> {
    report("collect_not_started", { sendId: send.id, reason })
    return (
      (await cas(
        send.id,
        { from: ["COLLECTING", "UNCERTAIN"], absent: ["live.collect.payStartedAt"] },
        { status: "FAILED", failureReason: "COLLECT_NOT_STARTED" },
      )) ?? reload(send)
    )
  }

  /**
   * Re-reads the one fixed invoice about to be paid: the issuer's invoice
   * transaction (by the id the mint answered) and invoiceFromHash. The
   * evidence goes onto the pay claim. A refusal pays nothing.
   */
  async function verifyBeforePay(
    leg: { hash: string; bolt11: string; transactionId?: string },
    issuer: string,
    amountMicro: bigint,
  ): Promise<{ ok: true; evidence: LiveEvidenceEntry } | { ok: false; reason: string }> {
    if (!leg.transactionId) return { ok: false, reason: "no_transaction_id" }
    let tx: unknown
    let inv: unknown
    try {
      tx = await ibex.transactionDetails(leg.transactionId)
      inv = await ibex.invoiceFromHash(leg.hash)
    } catch {
      return { ok: false, reason: "unavailable" }
    }
    const r = readInvoiceBeforePay(tx, inv, {
      transactionId: leg.transactionId,
      accountId: issuer,
      hash: leg.hash,
      bolt11: leg.bolt11,
      amountMicro,
      now: now(),
      minRemainingMs: PAY_EXPIRY_MARGIN_MS,
    })
    if (!r.ok) {
      report("invoice_unverified", { hash: leg.hash, reason: r.reason })
      return r
    }
    return {
      ok: true,
      evidence: ev("invoice_verified", {
        ref: leg.transactionId,
        sha256: sha256Hex(json({ tx, inv })),
      }),
    }
  }

  /** Only the request that inserted the send calls this. */
  async function startCollect(record: Send): Promise<Send> {
    let send = record
    if (prod && (!productionLive() || !payCovers(send)))
      return notStarted(send, "production_closed")
    const clearing = clearingId()
    const total = BigInt(send.totalMicro)
    let minted: Awaited<ReturnType<LiveIbexPort["mintInvoice"]>>
    try {
      minted = await ibex.mintInvoice({
        accountId: clearing,
        amountMicro: total,
        memo: `Flash USDT send ${send.id}`,
      })
    } catch (error) {
      minted = error instanceof Error ? error : new Error("mint")
    }
    if (minted instanceof Error) return notStarted(send, "mint")
    const withHash = await cas(
      send.id,
      { from: ["COLLECTING"], absent: ["live.collect"] },
      {
        "live.collect": {
          hash: minted.hash,
          bolt11: minted.bolt11,
          mintedAt: now(),
          ...(minted.transactionId ? { invoiceTransactionId: minted.transactionId } : {}),
        },
      },
      [ev("collect_invoice", { ref: minted.hash })],
    )
    if (!withHash) return reload(send)
    send = withHash
    const marked = await ibex
      .markInternal({
        hash: minted.hash,
        senderWalletId: send.walletId,
        recipientWalletId: clearing,
      })
      .catch((error: unknown) => (error instanceof Error ? error : new Error("mark")))
    if (marked instanceof Error) return notStarted(send, "marker")
    // The exact fixed invoice, re-read before the customer is debited.
    const verified = await verifyBeforePay(minted, clearing, total)
    if (!verified.ok) return notStarted(send, `invoice_${verified.reason}`)
    // Under a permit, the customer's debit starts only for its one send and
    // only before it expires. Production: only a send this policy covers,
    // while production is open and not killed.
    if (prod) {
      if (!productionLive() || !payCovers(send))
        return notStarted(send, "production_closed")
    } else if (!funded() && !(permitLive() && permitCoversSend(send)))
      return notStarted(send, "permit_expired")

    // The point of no return: one compare-and-set, then one pay call.
    const claimed = await cas(
      send.id,
      {
        from: ["COLLECTING"],
        absent: ["live.collect.payStartedAt"],
        equals: { "live.collect.hash": minted.hash },
      },
      { "live.collect.payStartedAt": now() },
      [verified.evidence],
    )
    if (!claimed) return reload(send)
    let reply: PayReply | undefined
    try {
      reply = await ibex.payInvoice({
        fromAccountId: send.walletId,
        bolt11: minted.bolt11,
      })
    } catch {
      reply = undefined
    }
    report("collect_pay_outcome", { sendId: send.id, replied: reply !== undefined })
    return settleCollect(claimed, reply)
  }

  async function toUncertain(
    send: Send,
    leg: "collect" | "dispatch",
    from: UsdtSendStatus[],
  ) {
    return (
      (await cas(send.id, { from }, { "status": "UNCERTAIN", "live.uncertainLeg": leg }, [
        ev("uncertain", { detail: leg }),
      ])) ?? reload(send)
    )
  }

  /** In flight with no answer: UNCERTAIN once stale; never acted on again. */
  async function staleOr(send: Send, leg: "collect" | "dispatch"): Promise<Send> {
    const since =
      leg === "collect" ? send.live?.collect?.payStartedAt : send.live?.dispatchStartedAt
    const inFlight = leg === "collect" ? "COLLECTING" : "DISPATCHING"
    if (send.status !== inFlight || age(since ?? send.createdAt) < LIVE_STALE_MS)
      return send
    report(`${leg}_interrupted`, { sendId: send.id })
    return toUncertain(send, leg, [inFlight])
  }

  /** Resolves a started collection from its own invoice and both legs' rows. */
  async function settleCollect(send: Send, reply?: PayReply): Promise<Send> {
    const leg = send.live?.collect
    if (!leg?.payStartedAt) return send
    const clearing = clearingId()
    const total = BigInt(send.totalMicro)
    const open: UsdtSendStatus[] = ["COLLECTING", "UNCERTAIN"]
    let invoice: unknown
    try {
      invoice = await ibex.invoiceFromHash(leg.hash)
    } catch {
      return staleOr(send, "collect")
    }
    if (invoice === null) {
      report("collect_invoice_not_found", { sendId: send.id })
      return staleOr(send, "collect")
    }
    const state = readInvoiceState(invoice, {
      hash: leg.hash,
      bolt11: leg.bolt11,
      now: now(),
      graceMs: INVOICE_GRACE_MS,
    })
    switch (state.state) {
      case "open":
        return staleOr(send, "collect")
      case "unreadable":
        report("collect_invoice_unreadable", { sendId: send.id, reason: state.reason })
        return send.status === "COLLECTING"
          ? toUncertain(send, "collect", ["COLLECTING"])
          : send
      case "expired_unpaid":
        return (
          (await cas(
            send.id,
            { from: open, equals: { "live.collect.hash": leg.hash } },
            {
              "status": "FAILED",
              "failureReason": "COLLECT_UNPAID",
              "live.uncertainLeg": null,
            },
            [ev("collect_unpaid", { ref: leg.hash, sha256: sha256Hex(json(invoice)) })],
          )) ?? reload(send)
        )
    }
    if (!state.creditTransactionId) return staleOr(send, "collect")
    let credit: unknown
    let debit: unknown = reply?.transaction
    try {
      credit = await ibex.transactionDetails(state.creditTransactionId)
      if (debit === undefined)
        debit = await ibex.findPayerDebit({ accountId: send.walletId, hash: leg.hash })
    } catch {
      return staleOr(send, "collect")
    }
    if (credit === null || debit === null || debit === undefined)
      return staleOr(send, "collect")
    const c = readInternalCredit(credit, {
      transactionId: state.creditTransactionId,
      accountId: clearing,
      hash: leg.hash,
      amountMicro: total,
    })
    const b = readInternalDebit(debit, { accountId: send.walletId, amountMicro: total })
    if (!c.ok || !b.ok) {
      report("collect_evidence_mismatch", {
        sendId: send.id,
        credit: c.ok ? "ok" : c.reason,
        debit: b.ok ? "ok" : b.reason,
      })
      // Funds may sit in clearing: an operator must resolve this (no client
      // path exists). Flagged so the follow-up queue can find it.
      if (send.status === "COLLECTING") {
        const moved = await toUncertain(send, "collect", ["COLLECTING"])
        return (
          (await cas(
            moved.id,
            { from: ["UNCERTAIN"] },
            { "live.followUp": "collect_evidence_mismatch" },
          )) ?? moved
        )
      }
      return send
    }
    return (
      (await cas(
        send.id,
        { from: open, equals: { "live.collect.hash": leg.hash } },
        {
          "status": "COLLECTED",
          "live.uncertainLeg": null,
          "live.collect.debitTransactionId": b.transactionId,
          "live.collect.creditTransactionId": c.transactionId,
        },
        [
          ev("collect_debit", { ref: b.transactionId, sha256: sha256Hex(json(debit)) }),
          ev("collect_credit", { ref: c.transactionId, sha256: sha256Hex(json(credit)) }),
        ],
      )) ?? reload(send)
    )
  }

  async function driveCollecting(send: Send): Promise<Send> {
    if (!send.live?.collect?.payStartedAt)
      return age(send.createdAt) < LIVE_STALE_MS ? send : notStarted(send, "interrupted")
    const settled = await settleCollect(send)
    return settled.status === "COLLECTED" ? dispatch(settled) : settled
  }

  // --- dispatch -------------------------------------------------------------

  async function dispatch(send: Send): Promise<Send> {
    if (send.status !== "COLLECTED" || !send.live) return send
    if (!payCovers(send)) {
      report("dispatch_held", { sendId: send.id, killed: p.killed })
      return send
    }
    const clearing = clearingId()
    const amount = BigInt(send.amountMicro)
    try {
      const float = await ibex.balanceMicro(clearing)
      if (float < amount + (p.clearingFloatMinMicro ?? 0n)) {
        report("clearing_float_low", { sendId: send.id })
        return send
      }
    } catch {
      return send
    }
    const claimed = await cas(
      send.id,
      { from: ["COLLECTED"] },
      { "status": "DISPATCHING", "live.dispatchStartedAt": now() },
    )
    if (!claimed) return reload(send)
    let outcome: DispatchOutcome
    try {
      outcome = await ibex.sendCrypto({
        fromAccountId: clearing,
        sendInfoId: claimed.live!.sendInfoId,
        amountMicro: amount,
      })
    } catch (error) {
      outcome = {
        kind: "unknown",
        detail: error instanceof Error ? error.name : "thrown",
      }
    }
    report("dispatch_outcome", { sendId: send.id, kind: outcome.kind })
    if (outcome.kind === "unknown")
      return toUncertain(claimed, "dispatch", ["DISPATCHING"])
    return accept(claimed, outcome.transactionId, [
      ev("dispatch_accepted", { ref: outcome.transactionId }),
    ])
  }

  /** Records the provider id of this send's one dispatch, late answers included. */
  async function accept(
    send: Send,
    transactionId: string,
    evidence: LiveEvidenceEntry[],
  ) {
    const set = {
      "status": "PENDING",
      "providerTransactionId": transactionId,
      "checkedAt": now(),
      "live.uncertainLeg": null,
    }
    return (
      (await cas(
        send.id,
        { from: ["DISPATCHING"], absent: ["providerTransactionId"] },
        set,
        evidence,
      )) ??
      (await cas(
        send.id,
        {
          from: ["UNCERTAIN"],
          absent: ["providerTransactionId"],
          equals: { "live.uncertainLeg": "dispatch" },
        },
        set,
        evidence,
      )) ??
      reload(send)
    )
  }

  async function flag(send: Send, followUp: string, from: UsdtSendStatus[] = OPEN) {
    if (send.live?.followUp === followUp) return send
    return (await cas(send.id, { from }, { "live.followUp": followUp })) ?? send
  }

  /** Verified read-back of the dispatch from the clearing account. */
  async function readBack(send: Send): Promise<Send> {
    const txId = send.providerTransactionId
    if (!txId || !send.live) return send
    const clearing = clearingId()
    let tx: unknown
    try {
      tx = await ibex.getCryptoSendTransaction(txId)
    } catch {
      return reload(send)
    }
    if (tx === undefined) {
      report("accepted_send_not_found", { sendId: send.id })
      return reload(send)
    }
    const r = readIbexCryptoSend(tx, {
      transactionId: txId,
      accountId: clearing,
      amountMicro: BigInt(send.amountMicro),
    })
    if (!r.ok) {
      report("ibex_readback_refused", { sendId: send.id, reason: r.reason })
      return reload(send)
    }
    // Recipient facts from the read itself and from a signed webhook for this
    // exact transaction. Any disagreement stops here for an operator.
    const own = readRecipientFacts(tx)
    const facts = own.ok
      ? mergeRecipientFacts(own, send.live.recipient ?? {})
      : (own as { ok: false; reason: string })
    if (!facts.ok) {
      report("recipient_conflict", { sendId: send.id, reason: facts.reason })
      return flag(send, `recipient_conflict:${facts.reason}`)
    }
    if (facts.sendInfoId !== undefined && facts.sendInfoId !== send.live.sendInfoId) {
      report("recipient_conflict", { sendId: send.id, reason: "send_info" })
      return flag(send, "recipient_conflict:send_info")
    }
    const evidence = [
      ev("dispatch_readback", {
        ref: txId,
        sha256: sha256Hex(json(tx)),
        detail: r.status,
      }),
    ]
    const guard = {
      from: ["PENDING", "UNCERTAIN"] as UsdtSendStatus[],
      equals: { providerTransactionId: txId },
    }
    if (r.status === "pending") {
      if (send.status === "PENDING" && !send.live.dispatchFailedSeenAt)
        return reload(send)
      return (
        (await cas(
          send.id,
          guard,
          {
            "status": "PENDING",
            "live.uncertainLeg": null,
            "live.dispatchFailedSeenAt": null,
          },
          evidence,
        )) ?? reload(send)
      )
    }
    if (r.status === "completed") {
      const proof = proveRecipient(facts, {
        sendInfoId: send.live.sendInfoId,
        address: send.address,
      })
      // IBEX says completed, but Flash cannot show who received it. Not
      // final: the record stays open, flagged, and its lock stays held.
      const unproven = async (reason: string) => {
        report("completion_unproven", { sendId: send.id, reason })
        return (
          (await cas(
            send.id,
            guard,
            {
              "status": "PENDING",
              "live.uncertainLeg": null,
              "live.followUp": `completion_unproven:${reason}`,
            },
            evidence,
          )) ?? reload(send)
        )
      }
      if (!proof.ok) return unproven(proof.reason)
      // The provider's hash and status are claims; the chain must show this
      // exact transaction crediting the approved address with exactly A.
      if (!d.chain) return unproven("chain_unconfigured")
      const onChain = await d.chain({
        txHash: proof.txHash,
        address: send.address,
        amountMicro: BigInt(send.amountMicro),
      })
      if (!onChain.ok) return unproven(`chain_${onChain.reason}`)
      evidence.push(
        ev("chain_verified", {
          ref: proof.txHash,
          detail: `block ${onChain.blockNumber} ${onChain.blockHash}; finalized ${onChain.finalized}`,
        }),
      )
      const fee = readDispatchFee(tx, contracts.sendFee)
      const set: Record<string, unknown> = {
        "status": "COMPLETED",
        "txHash": proof.txHash,
        "live.uncertainLeg": null,
        "live.followUp": null,
        "live.providerFee": fee.raw,
      }
      if (fee.actualFeeMicro !== undefined) {
        const variance = BigInt(send.feeMicro) - fee.actualFeeMicro
        set["live.actualFeeMicro"] = fee.actualFeeMicro.toString()
        set["live.feeVarianceMicro"] = variance.toString()
        if (variance < 0n)
          report("fee_overrun", { sendId: send.id, varianceMicro: variance.toString() })
      } else report("fee_audit_unverified", { sendId: send.id })
      return (await cas(send.id, guard, set, evidence)) ?? reload(send)
    }

    // "failed". A refund is minted only when nothing suggests the transfer
    // reached the chain, and only on a second failed read well after the first.
    if (showsChainActivity(facts)) {
      report("refund_refused_chain_activity", { sendId: send.id })
      return (
        (await cas(
          send.id,
          guard,
          {
            "status": "UNCERTAIN",
            "live.uncertainLeg": "dispatch",
            "live.followUp": "failed_with_chain_activity",
          },
          evidence,
        )) ?? reload(send)
      )
    }
    const firstSeen = send.live.dispatchFailedSeenAt
    if (!firstSeen) {
      report("dispatch_failed_first_read", { sendId: send.id })
      return (
        (await cas(
          send.id,
          { ...guard, absent: ["live.dispatchFailedSeenAt"] },
          { "live.dispatchFailedSeenAt": now() },
          evidence,
        )) ?? reload(send)
      )
    }
    if (age(firstSeen) < FAILED_CONFIRM_MS) return send
    const failed = await cas(
      send.id,
      guard,
      {
        "status": "REFUNDING",
        "failureReason": "PROVIDER_FAILED",
        "live.uncertainLeg": null,
      },
      evidence,
    )
    return failed ? refundStep(failed) : reload(send)
  }

  // --- lost dispatch reply: recovery from the clearing account ---------------

  /**
   * UNCERTAIN(dispatch) with no provider id: the one send may or may not have
   * executed. Lists the clearing account (bounded), reads candidate
   * transactions directly, and adopts one only if that read names this send's
   * own send-info (and, where named, the approved address) and no other
   * candidate does. Absence, a coincidental amount and date, or a listed row
   * alone are never adopted, and never lead to a resend or a refund: the send
   * stays UNCERTAIN with what was scanned and why.
   */
  async function recoverDispatch(send: Send): Promise<Send> {
    const live = send.live
    const startedAt = live?.dispatchStartedAt
    if (!live || !startedAt || send.providerTransactionId) return send
    if (live.recovery && age(live.recovery.checkedAt) < RECOVERY_POLL_MS) return send
    const clearing = clearingId()
    const amount = BigInt(send.amountMicro)
    let rows = 0
    let failure: string | undefined
    const ids: string[] = []
    try {
      for (let page = 0; page < RECOVERY_PAGES; page++) {
        const listed = await ibex.listAccountTransactions({
          accountId: clearing,
          page,
          limit: RECOVERY_PAGE_SIZE,
        })
        const sel = selectDispatchCandidates(listed, {
          accountId: clearing,
          amountMicro: amount,
          startedAt,
        })
        if (!sel.ok) {
          failure = sel.reason
          break
        }
        rows += sel.rows
        for (const id of sel.ids) if (!ids.includes(id)) ids.push(id)
        if (sel.rows < RECOVERY_PAGE_SIZE) break
        if (page === RECOVERY_PAGES - 1) {
          // A full final page may still be the end. Check before claiming that
          // the candidates we read are the only ones in the clearing account.
          const next = await ibex.listAccountTransactions({
            accountId: clearing,
            page: page + 1,
            limit: RECOVERY_PAGE_SIZE,
          })
          if (!Array.isArray(next)) failure = "list_shape"
          else if (next.length) failure = "page_limit"
        }
      }
    } catch {
      failure = "list_unavailable"
    }

    const matches = new Map<string, { facts: RecipientFacts; sha256: string }>()
    const notes = new Set<string>()
    let conflict: string | undefined
    if (!failure)
      for (const id of ids.slice(0, RECOVERY_MAX_DETAILS)) {
        let tx: unknown
        try {
          tx = await ibex.getCryptoSendTransaction(id)
        } catch {
          notes.add("detail_unavailable")
          continue
        }
        if (tx === undefined) {
          notes.add("detail_not_found")
          continue
        }
        const r = readIbexCryptoSend(tx, {
          transactionId: id,
          accountId: clearing,
          amountMicro: amount,
        })
        if (!r.ok) {
          notes.add(`detail_${r.reason}`)
          continue
        }
        const who = identifyDispatch(tx, {
          sendInfoId: live.sendInfoId,
          address: send.address,
        })
        if (who.kind === "match")
          matches.set(id, { facts: who.facts, sha256: sha256Hex(json(tx)) })
        else if (who.kind === "conflict") conflict ??= who.reason
        else if (who.kind === "unidentified") notes.add(who.reason)
      }
    if (!conflict && matches.size > 1) conflict = "multiple_matches"

    const incomplete =
      failure ?? (ids.length > RECOVERY_MAX_DETAILS ? "too_many_candidates" : undefined)
    if (!conflict && !incomplete && notes.size === 0 && matches.size === 1) {
      const [[txId, found]] = [...matches.entries()]
      report("dispatch_recovered", { sendId: send.id, transactionId: txId })
      const adopted = await accept(send, txId, [
        ev("dispatch_recovered", {
          ref: txId,
          sha256: found.sha256,
          detail: "send_info",
        }),
      ])
      if (adopted.providerTransactionId !== txId) {
        // Something else (a webhook) recorded a different transaction.
        report("transaction_conflict", { sendId: send.id })
        return flag(adopted, "transaction_conflict")
      }
      return readBack(adopted)
    }

    const reason =
      conflict ??
      incomplete ??
      (ids.length === 0 ? "no_candidates" : ([...notes][0] ?? "no_match"))
    report("dispatch_recovery_unproven", {
      sendId: send.id,
      reason,
      rows,
      candidates: ids.length,
    })
    const changed = live.recovery?.reason !== reason
    return (
      (await cas(
        send.id,
        {
          from: ["UNCERTAIN"],
          absent: ["providerTransactionId"],
          equals: { "live.uncertainLeg": "dispatch" },
        },
        {
          "live.recovery": {
            checkedAt: now(),
            attempts: (live.recovery?.attempts ?? 0) + 1,
            reason,
            rows,
            candidates: ids.length,
          },
          "live.followUp": conflict
            ? `dispatch_recovery_conflict:${conflict}`
            : `dispatch_unresolved:${reason}`,
        },
        changed
          ? [
              ev("dispatch_recovery_unproven", {
                detail: `${reason}; rows ${rows}; candidates ${ids.length}`,
              }),
            ]
          : undefined,
      )) ?? reload(send)
    )
  }

  // --- refund -------------------------------------------------------------

  async function mintRefund(send: Send, attempt: number, replacing?: string) {
    let minted: Awaited<ReturnType<LiveIbexPort["mintInvoice"]>>
    try {
      minted = await ibex.mintInvoice({
        accountId: send.walletId,
        amountMicro: BigInt(send.totalMicro),
        memo: `Flash USDT send refund ${send.id}`,
      })
    } catch (error) {
      minted = error instanceof Error ? error : new Error("mint")
    }
    if (minted instanceof Error) return null
    return cas(
      send.id,
      replacing
        ? { from: ["REFUNDING"], equals: { "live.refund.hash": replacing } }
        : { from: ["REFUNDING"], absent: ["live.refund"] },
      {
        "live.refund": {
          hash: minted.hash,
          bolt11: minted.bolt11,
          mintedAt: now(),
          attempt,
          ...(minted.transactionId ? { invoiceTransactionId: minted.transactionId } : {}),
        },
      },
      [ev("refund_invoice", { ref: minted.hash, detail: `attempt ${attempt}` })],
    )
  }

  async function refundStep(record: Send, depth = 0): Promise<Send> {
    let send = record
    if (send.status !== "REFUNDING") return send
    const clearing = clearingId()
    // Killed: a refund already paid is still settled from reads; nothing new
    // is minted or paid until the switch is cleared. Nothing new without
    // payment authority either (recovery only reads).
    if (!payCovers(send) && !send.live?.refund?.payStartedAt) {
      report("refund_held", { sendId: send.id })
      return send
    }
    if (!send.live?.refund) {
      const minted = await mintRefund(send, 1)
      if (!minted) return reload(send)
      send = minted
    }
    const leg = send.live!.refund!
    if (!leg.payStartedAt) {
      const marked = await ibex
        .markInternal({
          hash: leg.hash,
          senderWalletId: clearing,
          recipientWalletId: send.walletId,
        })
        .catch((error: unknown) => (error instanceof Error ? error : new Error("mark")))
      if (marked instanceof Error) {
        report("refund_marker_failed", { sendId: send.id })
        return send
      }
      const verified = await verifyBeforePay(
        { hash: leg.hash, bolt11: leg.bolt11, transactionId: leg.invoiceTransactionId },
        send.walletId,
        BigInt(send.totalMicro),
      )
      if (!verified.ok) {
        // Unreadable now: try again next pass. Expiring or no longer open: its
        // own state decides (settleRefund replaces an unpaid one). Anything
        // else waits for an operator.
        const flagged = ["unavailable", "expiring", "state"].includes(verified.reason)
          ? send
          : await flag(send, `refund_invoice_unverified:${verified.reason}`, [
              "REFUNDING",
            ])
        return settleRefund(flagged, depth)
      }
      const claimed = await cas(
        send.id,
        {
          from: ["REFUNDING"],
          absent: ["live.refund.payStartedAt"],
          equals: { "live.refund.hash": leg.hash },
        },
        { "live.refund.payStartedAt": now() },
        [verified.evidence],
      )
      if (!claimed) return reload(send)
      send = claimed
      try {
        await ibex.payInvoice({ fromAccountId: clearing, bolt11: leg.bolt11 })
      } catch {
        // Settled only from the refund invoice's own state below.
      }
    }
    return settleRefund(send, depth)
  }

  async function settleRefund(send: Send, depth: number): Promise<Send> {
    const leg = send.live!.refund!
    let invoice: unknown
    try {
      invoice = await ibex.invoiceFromHash(leg.hash)
    } catch {
      return send
    }
    if (invoice === null) return send
    const state = readInvoiceState(invoice, {
      hash: leg.hash,
      bolt11: leg.bolt11,
      now: now(),
      graceMs: INVOICE_GRACE_MS,
    })
    if (state.state === "expired_unpaid") {
      // A replacement is a new refund: only with payment authority.
      if (!payCovers(send)) {
        report("refund_held", { sendId: send.id })
        return send
      }
      if (leg.attempt >= MAX_REFUND_ATTEMPTS || depth > 0) {
        report("refund_stalled", { sendId: send.id, attempt: leg.attempt })
        return flag(send, "refund_stalled", ["REFUNDING"])
      }
      const replaced = await mintRefund(send, leg.attempt + 1, leg.hash)
      return replaced ? refundStep(replaced, depth + 1) : reload(send)
    }
    if (state.state !== "settled" || !state.creditTransactionId) return send
    let credit: unknown
    try {
      credit = await ibex.transactionDetails(state.creditTransactionId)
    } catch {
      return send
    }
    const c = readInternalCredit(credit, {
      transactionId: state.creditTransactionId,
      accountId: send.walletId,
      hash: leg.hash,
      amountMicro: BigInt(send.totalMicro),
    })
    if (!c.ok) {
      report("refund_evidence_mismatch", { sendId: send.id, reason: c.reason })
      return flag(send, `refund_evidence_mismatch:${c.reason}`, ["REFUNDING"])
    }
    return (
      (await cas(
        send.id,
        { from: ["REFUNDING"], equals: { "live.refund.hash": leg.hash } },
        {
          "status": "REFUNDED",
          "live.followUp": null,
          "live.refund.creditTransactionId": c.transactionId,
        },
        [ev("refund_credit", { ref: c.transactionId, sha256: sha256Hex(json(credit)) })],
      )) ?? reload(send)
    )
  }

  // --- progress (server only) -------------------------------------------------

  async function reload(send: Send) {
    return (await store.getSend(send.accountId, send.id)) ?? send
  }

  /**
   * Automated progress needs read-back authority for the send and its own
   * stored clearing account to be the current one. A missing or replaced
   * clearing account holds the send for reconciliation: no provider call, and
   * never a draw from another wallet. Null when the send may proceed; each
   * money-starting step then checks payment authority on its own.
   */
  async function clearingHold(send: Send): Promise<Send | null> {
    const stored = send.live?.clearingAccountId
    if (!stored || stored !== p.clearingAccountId) {
      report("clearing_mismatch", { sendId: send.id })
      return flag(send, "clearing_mismatch")
    }
    if (!readCovers(send)) {
      // Under a permit, any row but the permitted send stays where it is.
      report(
        permit ? "permit_scope_hold" : prod ? "production_scope_hold" : "progress_held",
        { sendId: send.id },
      )
      // Checked, so held rows never crowd the permitted send out of a lease.
      if (permit || prod) await store.touch(send.id, now())
      return send
    }
    return null
  }

  /**
   * Brings a live send forward: the server worker's and the webhook's path,
   * never a customer read. Never pays or sends a second time.
   */
  async function drive(record: Send): Promise<Send> {
    const send = record
    if (!send.live || send.simulated || TERMINAL.includes(send.status)) return send
    if (!mine(send)) {
      // Another environment's row: never moved, never flagged, never read
      // from the provider here. Checked, so it never crowds out a lease.
      report("environment_hold", { sendId: send.id })
      await store.touch(send.id, now())
      return send
    }
    const held = await clearingHold(send)
    if (held) return held
    const at = now()
    if (send.checkedAt && at.getTime() - send.checkedAt.getTime() < RECHECK_MS)
      return send
    await store.touch(send.id, at)
    send.checkedAt = at
    switch (send.status) {
      case "COLLECTING":
        return driveCollecting(send)
      case "COLLECTED":
        return dispatch(send)
      case "DISPATCHING":
        return staleOr(send, "dispatch")
      case "PENDING":
        return readBack(send)
      case "REFUNDING":
        return refundStep(send)
      case "UNCERTAIN":
        return send.live.uncertainLeg === "collect"
          ? driveCollecting(send)
          : send.providerTransactionId
            ? readBack(send)
            : recoverDispatch(send)
      default:
        return send
    }
  }

  /** The worker's entry point for one send. */
  async function advance(accountId: string, id: string): Promise<Send> {
    const send = await store.getSend(accountId, id)
    if (!send || send.simulated || !send.live) return fail("NOT_FOUND")
    return drive(send)
  }

  // --- customer reads: the stored record, no provider call, no write --------

  async function replay(prior: Send, quoteId: string) {
    if (prior.simulated || !prior.live || !mine(prior)) fail("NOT_FOUND")
    if (prior.quoteId !== quoteId) fail("IDEMPOTENCY_KEY_REUSED")
    return prior
  }

  async function get(accountId: string, id: string): Promise<Send> {
    const send = await store.getSend(accountId, id)
    if (!send || send.simulated || !send.live || !mine(send)) return fail("NOT_FOUND")
    return send
  }

  /**
   * This account's send for a quote, after a lost reply. Another account's
   * send, a simulated one or none are indistinguishable: NOT_FOUND.
   */
  async function getByQuote(accountId: string, quoteId: string): Promise<Send> {
    const send = await store.findSendByQuote(quoteId)
    if (
      !send ||
      send.accountId !== accountId ||
      send.simulated ||
      !send.live ||
      !mine(send)
    )
      return fail("NOT_FOUND")
    return send
  }

  async function list(accountId: string, first = 20): Promise<Send[]> {
    const limit = Math.max(1, Math.min(MAX_LIST, Math.floor(first) || 20))
    const sends = await store.listSends(accountId, false, limit)
    return sends.filter((s) => s.live && mine(s))
  }

  // --- signed webhook ---------------------------------------------------------

  /**
   * A signed IBEX Hub type-10 event names a transaction and a send-info. Only
   * storage: the delivery is recorded on the send it belongs to. Throws when
   * storing fails, so the webhook can ask IBEX to redeliver.
   */
  async function recordHubSignal(s: HubSignalInput): Promise<"recorded" | "ignored"> {
    const send = await store.findSendBySendInfo(s.sendInfoId)
    if (!send?.live || !mine(send)) return "ignored"
    if (
      send.live.evidence?.some(
        (e) => e.kind === "webhook" && s.webhookId && e.ref === s.webhookId,
      )
    )
      return "recorded"
    const recorded = await store.update(send.id, { from: ALL }, {}, [
      ev("webhook", {
        ref: s.webhookId ?? "unidentified",
        detail: s.transactionId,
        ...(s.facts ? { recipient: s.facts } : {}),
      }),
    ])
    if (!recorded) throw new Error("USDT send webhook could not be recorded")
    return "recorded"
  }

  /**
   * Positive reconciliation: the named transaction is read back and must be
   * this send's dispatch (clearing account, type 10, USDT, amount A) before
   * its id is adopted, its recipient facts kept, or its state applied.
   */
  async function reconcileHubSignal(
    s: HubSignalInput,
    opts: { recorded?: boolean } = {},
  ): Promise<"reconciled" | "ignored" | "refused" | "unavailable"> {
    if (!opts.recorded && (await recordHubSignal(s)) === "ignored") return "ignored"
    let send = await store.findSendBySendInfo(s.sendInfoId)
    if (!send?.live || !mine(send) || !p.clearingAccountId) return "ignored"
    if (!TERMINAL.includes(send.status) && (await clearingHold(send))) return "refused"
    if (send.providerTransactionId && send.providerTransactionId !== s.transactionId) {
      // A signed event for this send-info names a different transaction than
      // the one recorded: contradictory provider data, for an operator.
      report("webhook_transaction_mismatch", { sendId: send.id })
      await flag(send, "transaction_conflict")
      return "refused"
    }
    if (s.facts?.sendInfoId !== undefined && s.facts.sendInfoId !== send.live.sendInfoId)
      return "refused"
    let tx: unknown
    try {
      tx = await ibex.getCryptoSendTransaction(s.transactionId)
    } catch {
      return "unavailable"
    }
    const r =
      tx === undefined
        ? ({ ok: false, reason: "not_found" } as const)
        : readIbexCryptoSend(tx, {
            transactionId: s.transactionId,
            accountId: p.clearingAccountId,
            amountMicro: BigInt(send.amountMicro),
          })
    if (!r.ok) {
      report("webhook_readback_refused", { sendId: send.id, reason: r.reason })
      return "refused"
    }
    if (!send.providerTransactionId) {
      if (send.status !== "DISPATCHING" && send.status !== "UNCERTAIN") return "refused"
      send = await accept(send, s.transactionId, [
        ev("dispatch_adopted", { ref: s.transactionId, detail: s.webhookId }),
      ])
    }
    if (send.providerTransactionId !== s.transactionId) {
      report("webhook_transaction_mismatch", { sendId: send.id })
      await flag(send, "transaction_conflict")
      return "refused"
    }
    if (s.facts && Object.keys(s.facts).length) {
      const merged = mergeRecipientFacts(send.live?.recipient ?? {}, {
        ...s.facts,
        sendInfoId: s.sendInfoId,
      })
      if (!merged.ok) {
        report("recipient_conflict", { sendId: send.id, reason: merged.reason })
        await flag(send, `recipient_conflict:${merged.reason}`)
        return "refused"
      }
      const recipient = recipientFields(merged)
      send =
        (await cas(
          send.id,
          { from: OPEN, equals: { providerTransactionId: s.transactionId } },
          { "live.recipient": recipient },
        )) ?? send
    }
    if (!TERMINAL.includes(send.status)) await readBack(send)
    return "reconciled"
  }

  return {
    capability,
    createQuote,
    submit,
    get,
    getByQuote,
    list,
    advance,
    recordHubSignal,
    reconcileHubSignal,
  }
}

export type UsdtLiveSendService = ReturnType<typeof usdtLiveSendService>

// The customer-facing surface only: the GraphQL layer can reach nothing that
// moves money except submit.
export const asUsdtSendService = (s: UsdtLiveSendService): UsdtSendPublicService => ({
  capability: s.capability,
  createQuote: s.createQuote,
  submit: s.submit,
  get: s.get,
  getByQuote: s.getByQuote,
  list: s.list,
})
