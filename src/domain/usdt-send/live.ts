import { createHash } from "crypto"

import { USDTAmount } from "@domain/shared/MoneyAmount"

import { IBEX_CRYPTO_SEND_TYPE_ID, parseUsdtMicro } from "./index"

/**
 * Pure rules for the restricted live TEST pilot of outbound USDT (Ethereum
 * ERC-20). No IO. See docs/usdt-send.md, "Live TEST pilot".
 *
 *   collect: the customer's USDT wallet pays a fixed invoice of exactly the
 *            quoted total T, minted on a dedicated Flash TEST clearing account
 *            (same currency, IBEX internal rail);
 *   dispatch: one crypto send of exactly the amount A from that clearing
 *            account to the one send-info created for the quote;
 *   refund:  only after a definitive failed dispatch, one invoice for T on the
 *            customer's wallet, paid from the clearing account.
 *
 * Provider semantics this file reads are limited to fields the repo already
 * relies on (flash-counterparty.ts, readIbexCryptoSend). What IBEX has not
 * documented is held behind code-level contracts below that are `null` until
 * evidence is recorded. They are not configuration: opening one is a reviewed
 * code change citing the evidence.
 */

export const MICRO_PER_CENT = 10_000n
export const USDT_CURRENCY_ID = USDTAmount.currencyId as number
const IBEX_LIGHTNING_RECEIVE = 1
const SETTLED_STATE = 1
const OPEN_STATE = 0
const PaymentHashRegex = /^[0-9a-f]{64}$/
const ProviderIdRegex = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/

export const isWholeCents = (micro: bigint) =>
  micro >= 0n && micro % MICRO_PER_CENT === 0n

/** Rounds up to the next whole cent: the invoice rail carries cents. */
export const ceilToCent = (micro: bigint) =>
  micro <= 0n ? 0n : ((micro + MICRO_PER_CENT - 1n) / MICRO_PER_CENT) * MICRO_PER_CENT

// ---------------------------------------------------------------------------
// Evidence gates (docs/usdt-send.md, orders/ARCHITECTURE.md "External gates").
//
//   E1  crypto/send.amount is what the recipient receives; the fee is taken
//       from the sending account, in USDT, in the fee fields named below
//   E2  the real body of GET /crypto/send/infos/{id}/fee
//   E3  a same-currency USDT invoice debits the payer exactly the invoice
//       amount with no fee, and credits the payee the same, at cent amounts
//   E4  a second pay of the same bolt11 is refused with no debit
//   E5  invoiceFromHash shows settled after a deliberately ignored pay reply
//
// A funded send needs all five. Until then the pilot quotes only.

//   E6  a debit cap enforced before execution: the customer can never be
//       debited more than T. The pre-pay re-read (readInvoiceBeforePay) is in
//       place but checks only what is paid, not what is debited; Pay Invoice
//       V2 has no maximum and a fee estimate binds nothing. Stays closed until
//       a binding collection mechanism is confirmed.
//   E7  recipient proof for finality: the dispatch's send-info id, destination
//       address and chain transaction id, read from IBEX for this transaction
//   FUNDED_STAGE_APPROVAL  the executive's written go for funded TEST sends,
//       recorded in code (not configuration)

export type LiveEvidenceGate = "E1" | "E2" | "E3" | "E4" | "E5" | "E6" | "E7"
export type LiveEvidence = Readonly<Record<LiveEvidenceGate, boolean>>
export const FUNDED_GATES: readonly LiveEvidenceGate[] = [
  "E1",
  "E2",
  "E3",
  "E4",
  "E5",
  "E6",
  "E7",
]
export const LIVE_EVIDENCE: LiveEvidence = Object.freeze({
  E1: false,
  // Opened 2026-12-02 from a live read-only TEST call (runs/PROVIDER-EVIDENCE.md):
  // GET /crypto/send/infos/{id}/fee?amount=1 answered
  // {"feeAmount":0.167572,"currencyId":29}; a second call answered
  // 0.16776600000000003. See IBEX_FEE_ESTIMATE_CONTRACT.
  E2: true,
  E3: false,
  E4: false,
  E5: false,
  E6: false,
  E7: false,
})

/**
 * The executive's approval of funded TEST sends. Null until given in writing;
 * a reviewed code change records it. While null, startup is read-only: a
 * `funded` stage in configuration still quotes only.
 */
export type FundedStageApproval = { approvedBy: string; approvedOn: string; ref: string }
export const FUNDED_STAGE_APPROVAL: FundedStageApproval | null = null

export const fundedEvidenceOpen = (e: LiveEvidence) =>
  FUNDED_GATES.every((gate) => e[gate] === true)
export const missingEvidence = (e: LiveEvidence) =>
  FUNDED_GATES.filter((gate) => e[gate] !== true)

/**
 * E2. GET /crypto/send/infos/{id}/fee?amount=<decimal USDT> answers a JSON
 * object whose `feeAmount` is the estimated fee in USDT (a JSON number, which
 * IBEX serializes from a binary float, so it may carry 12+ decimals) and whose
 * `currencyId` is 29. Recorded 2026-12-02 (runs/PROVIDER-EVIDENCE.md).
 */
export type FeeEstimateContract = { field: string; currencyId: number }
export const IBEX_FEE_ESTIMATE_CONTRACT: FeeEstimateContract | null = Object.freeze({
  field: "feeAmount",
  currencyId: 29,
})

/**
 * E1. Which Transaction fields carry the dispatch fee taken from the clearing
 * account, in USDT. `networkFee` is documented as "Network/miner fee, where
 * applicable"; its currency is not.
 */
export type SendFeeContract = { fields: readonly string[] }
export const IBEX_SEND_FEE_CONTRACT: SendFeeContract | null = null

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v)

/** An exact USDT amount; excess precision, exponents and signs are refused. */
export const exactUsdtMicro = (v: unknown): bigint | undefined =>
  typeof v === "number" && Number.isFinite(v)
    ? parseUsdtMicro(String(v))
    : typeof v === "string"
      ? parseUsdtMicro(v)
      : undefined

export type Read<T> = ({ ok: true } & T) | { ok: false; reason: string }

// ---------------------------------------------------------------------------
// Exact provider decimals. A fee estimate is not an amount anyone is debited:
// it is priced from, never paid. So it is read exactly as IBEX wrote it (any
// finite non-negative decimal, exponent forms included) and rounded once, up,
// at the billable cent. Amounts that move money keep the strict 6-place reader.

/** value = coefficient × 10^exponent, coefficient ≥ 0. */
export type ExactDecimal = { coefficient: bigint; exponent: number }

const PROVIDER_DECIMAL = /^(0|[1-9]\d*)(?:\.(\d+))?(?:[eE]([+-]?\d{1,3}))?$/
const MAX_DECIMAL_TEXT = 64
const MAX_EXPONENT = 60

export function parseProviderDecimal(text: unknown): ExactDecimal | undefined {
  if (typeof text !== "string" || text.length > MAX_DECIMAL_TEXT) return undefined
  const m = PROVIDER_DECIMAL.exec(text)
  if (!m) return undefined
  const frac = m[2] ?? ""
  const exponent = Number(m[3] ?? "0") - frac.length
  if (Math.abs(exponent) > MAX_EXPONENT) return undefined
  return { coefficient: BigInt(m[1] + frac), exponent }
}

const pow10 = (n: number) => 10n ** BigInt(n)

/** The smallest whole number of 10^-decimals units that is ≥ d. */
export function ceilDecimal(d: ExactDecimal, decimals: number): bigint {
  const shift = d.exponent + decimals
  if (shift >= 0) return d.coefficient * pow10(shift)
  const div = pow10(-shift)
  return (d.coefficient + div - 1n) / div
}

export const decimalFromMicro = (micro: bigint): ExactDecimal => ({
  coefficient: micro,
  exponent: -6,
})

export function addDecimals(a: ExactDecimal, b: ExactDecimal): ExactDecimal {
  const exponent = Math.min(a.exponent, b.exponent)
  return {
    coefficient:
      a.coefficient * pow10(a.exponent - exponent) +
      b.coefficient * pow10(b.exponent - exponent),
    exponent,
  }
}

/** IBEX's decimal USDT for a request parameter: 1 USDT is "1", never micro units. */
export function ibexDecimalUsdt(micro: bigint): string {
  if (micro < 0n) throw new Error("negative USDT amount")
  const whole = micro / 1_000_000n
  const frac = (micro % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "")
  return frac ? `${whole}.${frac}` : whole.toString()
}

// ---------------------------------------------------------------------------
// E2 reader. Works on the bytes IBEX sent: their SHA-256 is the evidence, and
// the fee's own JSON text is kept exactly as written (not as a re-serialized
// float).

export const MAX_FEE_BODY_BYTES = 16_384
const AUDIT_BODY_CHARS = 2_048

export type FeeEstimateReading = {
  /** SHA-256 of the exact response bytes. */
  sha256: string
  /** The response text (truncated for audit). */
  body: string
} & Read<{
  estimate: ExactDecimal
  /** feeAmount exactly as it appears in the response. */
  text: string
  currencyId: number
}>

type JsonParseWithSource = (
  text: string,
  reviver: (
    this: unknown,
    key: string,
    value: unknown,
    context?: { source?: string },
  ) => unknown,
) => unknown

/** Parses JSON and returns each object's primitive members' source text. */
function parseJsonWithSource(text: string) {
  const sources = new WeakMap<object, Record<string, string>>()
  let sourceAvailable = true
  const value = (JSON.parse as unknown as JsonParseWithSource)(
    text,
    function (key, v, context) {
      if ((v === null || typeof v !== "object") && isRecord(this)) {
        if (typeof context?.source !== "string") sourceAvailable = false
        else {
          const own = sources.get(this) ?? {}
          own[key] = context.source
          sources.set(this, own)
        }
      }
      return v
    },
  )
  return { value, sources, sourceAvailable }
}

const occurrences = (text: string, key: string) =>
  text.split(JSON.stringify(key)).length - 1

export function readIbexFeeEstimate(
  bytes: Uint8Array,
  contract: FeeEstimateContract | null,
): FeeEstimateReading {
  const sha256 = createHash("sha256").update(bytes).digest("hex")
  let text: string
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes)
  } catch {
    return { sha256, body: "", ok: false, reason: "encoding" }
  }
  const body = text.slice(0, AUDIT_BODY_CHARS)
  const refuse = (reason: string): FeeEstimateReading => ({
    sha256,
    body,
    ok: false,
    reason,
  })
  if (!contract) return refuse("contract_unverified")
  if (bytes.length > MAX_FEE_BODY_BYTES) return refuse("size")
  let parsed: ReturnType<typeof parseJsonWithSource>
  try {
    parsed = parseJsonWithSource(text)
  } catch {
    return refuse("json")
  }
  const root = parsed.value
  if (!isRecord(root)) return refuse("shape")
  if (!parsed.sourceAvailable) return refuse("source_unavailable")
  // A repeated key would make "the" fee ambiguous.
  if (occurrences(text, contract.field) !== 1 || occurrences(text, "currencyId") !== 1)
    return refuse("ambiguous")
  if (root.currencyId !== contract.currencyId || typeof root.currencyId !== "number")
    return refuse("currency")
  const raw = root[contract.field]
  const source = parsed.sources.get(root)?.[contract.field]
  const feeText =
    typeof raw === "number" ? source : typeof raw === "string" ? raw : undefined
  if (typeof raw === "number" && !Number.isFinite(raw)) return refuse("fee")
  const estimate = parseProviderDecimal(feeText)
  if (!estimate || feeText === undefined) return refuse("fee")
  return {
    sha256,
    body,
    ok: true,
    estimate,
    text: feeText,
    currencyId: root.currencyId,
  }
}

// ---------------------------------------------------------------------------
// Pricing. The fee shown is IBEX's exact estimate plus the configured TEST
// margin, rounded up once, at the billable cent. The estimate (exact text and
// its micro ceiling) and the margin are kept on the quote.

export type LivePrice = {
  amountMicro: bigint
  /** The estimate rounded up to a whole micro, for the record only. */
  estimateMicro: bigint
  marginMicro: bigint
  feeMicro: bigint
  totalMicro: bigint
}

export function priceLiveQuote(args: {
  amountMicro: bigint
  estimate: ExactDecimal
  marginMicro: bigint
}): LivePrice | "INVALID_AMOUNT" | "INVALID_FEE" {
  const { amountMicro, estimate, marginMicro } = args
  if (amountMicro <= 0n || !isWholeCents(amountMicro)) return "INVALID_AMOUNT"
  if (estimate.coefficient < 0n || marginMicro < 0n || !isWholeCents(marginMicro))
    return "INVALID_FEE"
  const feeCents = ceilDecimal(addDecimals(estimate, decimalFromMicro(marginMicro)), 2)
  const feeMicro = feeCents * MICRO_PER_CENT
  return {
    amountMicro,
    estimateMicro: ceilDecimal(estimate, 6),
    marginMicro,
    feeMicro,
    totalMicro: amountMicro + feeMicro,
  }
}

/**
 * The scope of "the same transfer" for the open-transfer lock: who pays, from
 * which wallet, to which address, how much. Fee, quote, key and nonce are left
 * out on purpose, so a fresh quote or another device cannot start a second
 * matching transfer while one is unresolved.
 */
export function openTransferLock(t: {
  accountId: string
  walletId: string
  address: string
  amountMicro: string
}): string {
  return createHash("sha256")
    .update(
      [
        "flash-usdt-send-open:v1",
        t.accountId,
        t.walletId,
        t.address.toLowerCase(),
        t.amountMicro,
      ].join("|"),
    )
    .digest("hex")
}

// ---------------------------------------------------------------------------
// Owner approval of one exact transfer.

export type ApprovalTerms = {
  accountId: string
  walletId: string
  address: string
  amountMicro: string
  totalMicro: string
  clearingAccountId: string
}

export function liveApprovalDigest(t: ApprovalTerms): string {
  const canonical = [
    "flash-usdt-send-test-approval:v1",
    t.accountId,
    t.walletId,
    t.address.toLowerCase(),
    t.amountMicro,
    t.totalMicro,
    t.clearingAccountId,
  ].join("|")
  return createHash("sha256").update(canonical).digest("hex")
}

export const sha256Hex = (raw: string) => createHash("sha256").update(raw).digest("hex")

// ---------------------------------------------------------------------------
// Single-transfer TEST permit (live-config.ts, USDT_SEND_SINGLE_TEST_PERMIT).
//
// The owner's delegated go for ONE exact transfer, in place of the broad
// funded gates. It proves nothing: LIVE_EVIDENCE and FUNDED_STAGE_APPROVAL
// stay as they are. What the permit runs on without proof is listed here and
// nowhere else, so it is never read as a verified provider contract.

export const SINGLE_TEST_PERMIT_KIND = "flash-usdt-send-single-test-permit:v1"
/** Exactly 1.00 USDT to the recipient. */
export const SINGLE_TEST_PERMIT_AMOUNT_MICRO = 1_000_000n
/** The customer's total T may not pass 1.25 USDT. */
export const SINGLE_TEST_PERMIT_MAX_TOTAL_MICRO = 1_250_000n
/** A permit's life, from now to its expiry, at most this long when read. */
export const SINGLE_TEST_PERMIT_MAX_TTL_MS = 24 * 60 * 60_000

/**
 * Pilot assumptions the owner accepted for the one permitted transfer. Not
 * evidence: the collection still requires an explicit zero fee on the
 * customer's debit (readInternalDebit) and refuses otherwise.
 */
export const SINGLE_TEST_PERMIT_ASSUMPTIONS = Object.freeze({
  internalFeeZero: "owner-accepted-unverified",
} as const)

export type SingleTestPermitTerms = ApprovalTerms & {
  approvalDigest: string
  /** ISO-8601 UTC, as written in the permit. */
  expiresAt: string
  ref: string
}

/** The permit's identity: every term, the expiry included. */
export function singleTestPermitId(t: SingleTestPermitTerms): string {
  return sha256Hex(
    [
      SINGLE_TEST_PERMIT_KIND,
      t.accountId,
      t.walletId,
      t.address.toLowerCase(),
      t.amountMicro,
      t.totalMicro,
      t.clearingAccountId,
      t.approvalDigest,
      t.expiresAt,
      t.ref,
    ].join("|"),
  )
}

// ---------------------------------------------------------------------------
// Production (USDT_SEND_MODE=production; services/usdt-send/production-config.ts).
//
// Independent of the TEST gates above: LIVE_EVIDENCE, FUNDED_STAGE_APPROVAL
// and the single TEST permit are never read for production, and nothing here
// opens them. Production money movement rests on the executive's acceptance
// below, scoped to what it covers, plus the verifications the state machine
// already performs (exact debit and credit read back before any payout, the
// finalized on-chain credit before COMPLETED, unknown or conflicting evidence
// held in Checking, never a blind resubmit).

/**
 * The executive's acceptance, recorded in code (not configuration): a
 * same-currency USDT invoice paid on IBEX's internal rail debits the payer
 * exactly the invoice amount with no fee and credits the payee the same,
 * ONLY where payer and payee are both accounts of this same production Flash
 * IBEX organization and the collection is internal with an explicit zero fee.
 * It is what lets the fixed invoice of T bound the customer's debit in
 * production (the role E3/E6 play for TEST). It proves nothing else: the
 * debit and credit are still read back exactly, and a non-zero fee or any
 * other account refuses.
 */
export type ProductionAcceptance = Readonly<{
  scope: "same-org-internal-zero-fee-usdt-invoice"
  acceptedOn: string
  ref: string
}>
export const PRODUCTION_INVOICE_EXACTNESS_ACCEPTANCE: ProductionAcceptance | null =
  Object.freeze({
    scope: "same-org-internal-zero-fee-usdt-invoice",
    acceptedOn: "2026-12-02",
    ref: "executive acceptance relayed in the production USDT send work order",
  })

/** Margin added to IBEX's estimate in production, before one upward cent rounding. */
export const PRODUCTION_MARGIN_MICRO = 10_000n
/** IBEX's documented minimum crypto send. */
export const PRODUCTION_MIN_MICRO = 1_000_000n
/** General mode: per-account, per-UTC-day gross cap on totals (fees included). */
export const PRODUCTION_ACCOUNT_DAILY_CAP_MICRO = 5_000_000n
/** Pilot: exactly 1.00 USDT net to the recipient. */
export const PRODUCTION_PILOT_AMOUNT_MICRO = 1_000_000n
/** Pilot: the customer's wallet is never debited more than 1.25 USDT. */
export const PRODUCTION_PILOT_MAX_TOTAL_MICRO = 1_250_000n
/** Pilot authorization life, from now to its expiry, at most this long. */
export const PRODUCTION_PILOT_MAX_TTL_MS = 24 * 60 * 60_000
/** Clearing reserve that must remain above A, so Flash can absorb a fee overrun. */
export const PRODUCTION_MIN_CLEARING_RESERVE_MICRO = 1_000_000n
export const PRODUCTION_MAX_CLEARING_RESERVE_MICRO = 1_000_000_000n
export const PRODUCTION_PILOT_KIND = "flash-usdt-send-production-pilot:v1"

export type ProductionPilotTerms = {
  accountId: string
  walletId: string
  address: string
  amountMicro: string
  /** The pilot's debit ceiling. */
  maxTotalMicro: string
  /**
   * The exact total bound at deployment (after a private quote). Always set:
   * the parser and productionDigestOf refuse an empty or unbound total.
   */
  boundTotalMicro: string
  clearingAccountId: string
}

/**
 * The pilot's identity and its one-use key: every term but the expiry and the
 * reference. Stored as the send's approvalDigest (a unique index), so the
 * pilot moves money once, across replays, restarts, re-deployments of the
 * same terms and concurrent approvals.
 */
export function productionPilotDigest(t: ProductionPilotTerms): string {
  return sha256Hex(
    [
      PRODUCTION_PILOT_KIND,
      t.accountId,
      t.walletId,
      t.address.toLowerCase(),
      t.amountMicro,
      t.maxTotalMicro,
      t.boundTotalMicro,
      t.clearingAccountId,
    ].join("|"),
  )
}

/**
 * General mode: the customer's approval of one exact quote. The quote id
 * makes it unique per approval; the terms make any later change visible.
 */
export function productionQuoteDigest(t: ApprovalTerms & { quoteId: string }): string {
  return sha256Hex(
    [
      "flash-usdt-send-production-quote:v1",
      t.quoteId,
      t.accountId,
      t.walletId,
      t.address.toLowerCase(),
      t.amountMicro,
      t.totalMicro,
      t.clearingAccountId,
    ].join("|"),
  )
}

/** Pilot reservation key: the pilot's lifetime total, not a calendar day. */
export const productionPilotReserveKey = (digest: string) => `production-pilot:${digest}`
/** General reservation key: one account, one UTC day. */
export const productionAccountDayKey = (accountId: string, at: Date) =>
  `production:${at.toISOString().slice(0, 10)}:${accountId}`

// ---------------------------------------------------------------------------
// Internal-rail evidence. Field names are the ones flash-counterparty.ts and
// the PayInvoiceV2 / invoiceFromHash schemas already rely on.

const currencyOf = (tx: Record<string, unknown>) =>
  tx.currencyId !== undefined ? tx.currencyId : tx.currencyID

const stateIdOf = (inv: Record<string, unknown>): number | undefined => {
  const ids = [inv.stateId, isRecord(inv.state) ? inv.state.id : undefined].filter(
    (v) => v !== undefined && v !== null,
  )
  if (!ids.length || !ids.every((v) => typeof v === "number")) return undefined
  return new Set(ids).size === 1 ? (ids[0] as number) : undefined
}

/**
 * The payer's debit on an internal invoice pay: the `transaction` of the pay
 * reply, or the payer's own transaction details. Exact amount, explicit zero
 * fee, USDT, the expected account.
 */
export function readInternalDebit(
  tx: unknown,
  expect: { accountId: string; amountMicro: bigint },
): Read<{ transactionId: string }> {
  if (!isRecord(tx)) return { ok: false, reason: "shape" }
  if (typeof tx.id !== "string" || !ProviderIdRegex.test(tx.id))
    return { ok: false, reason: "id" }
  if (tx.accountId !== expect.accountId) return { ok: false, reason: "account" }
  if (currencyOf(tx) !== USDT_CURRENCY_ID) return { ok: false, reason: "currency" }
  if (exactUsdtMicro(tx.amount) !== expect.amountMicro)
    return { ok: false, reason: "amount" }
  if (tx.networkFee !== 0) return { ok: false, reason: "fee" }
  if (tx.onChainSendFee !== undefined && tx.onChainSendFee !== 0)
    return { ok: false, reason: "fee" }
  return { ok: true, transactionId: tx.id }
}

export type InvoiceState =
  | { state: "settled"; creditTransactionId?: string }
  | { state: "open" }
  | { state: "expired_unpaid" }
  | { state: "unreadable"; reason: string }

/** invoiceFromHash for the hash Flash recorded before paying. */
export function readInvoiceState(
  inv: unknown,
  expect: { hash: string; bolt11: string; now: Date; graceMs: number },
): InvoiceState {
  if (!isRecord(inv)) return { state: "unreadable", reason: "shape" }
  if (typeof inv.hash !== "string" || inv.hash.toLowerCase() !== expect.hash)
    return { state: "unreadable", reason: "hash" }
  if (inv.bolt11 !== undefined && inv.bolt11 !== expect.bolt11)
    return { state: "unreadable", reason: "bolt11" }
  const stateId = stateIdOf(inv)
  if (stateId === SETTLED_STATE) {
    const credit = inv.transactionId
    return typeof credit === "string" && ProviderIdRegex.test(credit)
      ? { state: "settled", creditTransactionId: credit }
      : { state: "settled" }
  }
  if (stateId !== OPEN_STATE) return { state: "unreadable", reason: "state" }
  const expiry =
    typeof inv.expiryDateUtc === "string" ? Date.parse(inv.expiryDateUtc) : NaN
  if (Number.isNaN(expiry)) return { state: "unreadable", reason: "expiry" }
  return expect.now.getTime() > expiry + expect.graceMs
    ? { state: "expired_unpaid" }
    : { state: "open" }
}

/** The payee's credit for that invoice (transaction details by credit id). */
export function readInternalCredit(
  tx: unknown,
  expect: { transactionId: string; accountId: string; hash: string; amountMicro: bigint },
): Read<{ transactionId: string }> {
  if (!isRecord(tx)) return { ok: false, reason: "shape" }
  if (tx.id !== expect.transactionId) return { ok: false, reason: "id" }
  if (tx.accountId !== expect.accountId) return { ok: false, reason: "account" }
  if (tx.transactionTypeId !== IBEX_LIGHTNING_RECEIVE)
    return { ok: false, reason: "type" }
  if (currencyOf(tx) !== USDT_CURRENCY_ID) return { ok: false, reason: "currency" }
  if (exactUsdtMicro(tx.amount) !== expect.amountMicro)
    return { ok: false, reason: "amount" }
  const inv = tx.invoice
  if (
    !isRecord(inv) ||
    typeof inv.hash !== "string" ||
    inv.hash.toLowerCase() !== expect.hash
  )
    return { ok: false, reason: "hash" }
  if (stateIdOf(inv) !== SETTLED_STATE) return { ok: false, reason: "unsettled" }
  return { ok: true, transactionId: expect.transactionId }
}

/** IBEX's crypto receive transaction type (an on-chain credit to an account). */
export const IBEX_CRYPTO_RECEIVE_TYPE = 9

/**
 * A posted on-chain receive credit (transaction details by its id): this id,
 * the expected receiving account, crypto receive, USDT, exactly the amount,
 * status completed. The chain hash is read separately (transaction network id).
 */
export function readCryptoReceiveCredit(
  tx: unknown,
  expect: { transactionId: string; accountId: string; amountMicro: bigint },
): Read<{ transactionId: string }> {
  if (!isRecord(tx)) return { ok: false, reason: "shape" }
  if (tx.id !== expect.transactionId) return { ok: false, reason: "id" }
  if (tx.accountId !== expect.accountId) return { ok: false, reason: "account" }
  if (tx.transactionTypeId !== IBEX_CRYPTO_RECEIVE_TYPE)
    return { ok: false, reason: "type" }
  if (currencyOf(tx) !== USDT_CURRENCY_ID) return { ok: false, reason: "currency" }
  if (exactUsdtMicro(tx.amount) !== expect.amountMicro)
    return { ok: false, reason: "amount" }
  if (tx.status !== "completed") return { ok: false, reason: "unposted" }
  return { ok: true, transactionId: expect.transactionId }
}

/**
 * The fixed invoice Flash is about to pay, re-read before the one pay call
 * (F8). Two reads, both by ids Flash recorded at mint:
 *   - the issuer's own invoice transaction (transaction details by the id the
 *     mint answered; the fields readInternalCredit already relies on): this
 *     id, the expected issuer account, receive type, USDT, exactly the amount,
 *     this hash and bolt11, still OPEN;
 *   - invoiceFromHash: this hash and exact bolt11, OPEN, and not expiring
 *     before the pay can land.
 * Anything missing or different refuses; nothing is paid. This checks what is
 * about to be paid. It does not bound what the payer is debited: Pay Invoice
 * V2 takes no maximum (gate E6 stays closed on that).
 */
export function readInvoiceBeforePay(
  tx: unknown,
  inv: unknown,
  expect: {
    transactionId: string
    accountId: string
    hash: string
    bolt11: string
    amountMicro: bigint
    now: Date
    minRemainingMs: number
  },
): Read<object> {
  if (!isRecord(tx) || !isRecord(inv)) return { ok: false, reason: "shape" }
  if (tx.id !== expect.transactionId) return { ok: false, reason: "id" }
  if (tx.accountId !== expect.accountId) return { ok: false, reason: "issuer" }
  if (tx.transactionTypeId !== IBEX_LIGHTNING_RECEIVE)
    return { ok: false, reason: "type" }
  if (currencyOf(tx) !== USDT_CURRENCY_ID) return { ok: false, reason: "currency" }
  if (exactUsdtMicro(tx.amount) !== expect.amountMicro)
    return { ok: false, reason: "amount" }
  const own = tx.invoice
  if (
    !isRecord(own) ||
    typeof own.hash !== "string" ||
    own.hash.toLowerCase() !== expect.hash
  )
    return { ok: false, reason: "hash" }
  if (own.bolt11 !== undefined && own.bolt11 !== expect.bolt11)
    return { ok: false, reason: "bolt11" }
  if (stateIdOf(own) !== undefined && stateIdOf(own) !== OPEN_STATE)
    return { ok: false, reason: "state" }
  if (typeof inv.hash !== "string" || inv.hash.toLowerCase() !== expect.hash)
    return { ok: false, reason: "hash" }
  if (inv.bolt11 !== expect.bolt11) return { ok: false, reason: "bolt11" }
  if (stateIdOf(inv) !== OPEN_STATE) return { ok: false, reason: "state" }
  const expiry =
    typeof inv.expiryDateUtc === "string" ? Date.parse(inv.expiryDateUtc) : NaN
  if (Number.isNaN(expiry)) return { ok: false, reason: "expiry" }
  if (expiry - expect.now.getTime() < expect.minRemainingMs)
    return { ok: false, reason: "expiring" }
  return { ok: true }
}

export const isPaymentHash = (h: unknown): h is string =>
  typeof h === "string" && PaymentHashRegex.test(h)

// ---------------------------------------------------------------------------
// Recovery of a dispatch whose reply was lost (UNCERTAIN, no provider id).
//
// IBEX lists an account's transactions (GET account transactions: id,
// createdAt, accountId, amount, networkFee, currencyId, transactionTypeId;
// no filter but the account, sorted by settledAt). A listed row is a hint
// only: account, type 10, USDT and the exact amount after the dispatch began
// say nothing about which transfer it is. Only a direct read of that
// transaction that names this send's own send-info can identify it.

/** Clock skew tolerated between Flash's dispatch start and IBEX's createdAt. */
export const RECOVERY_SKEW_MS = 5 * 60_000

export function selectDispatchCandidates(
  rows: unknown,
  expect: { accountId: string; amountMicro: bigint; startedAt: Date },
): Read<{ ids: string[]; rows: number }> {
  if (!Array.isArray(rows)) return { ok: false, reason: "list_shape" }
  const notBefore = expect.startedAt.getTime() - RECOVERY_SKEW_MS
  const ids: string[] = []
  for (const r of rows) {
    if (!isRecord(r)) continue
    if (typeof r.id !== "string" || !ProviderIdRegex.test(r.id)) continue
    if (r.accountId !== expect.accountId) continue
    if (r.transactionTypeId !== IBEX_CRYPTO_SEND_TYPE_ID) continue
    if (currencyOf(r) !== USDT_CURRENCY_ID) continue
    if (exactUsdtMicro(r.amount) !== expect.amountMicro) continue
    const created = typeof r.createdAt === "string" ? Date.parse(r.createdAt) : NaN
    // An unreadable date does not exclude a row; a readable earlier one does.
    if (!Number.isNaN(created) && created < notBefore) continue
    if (!ids.includes(r.id)) ids.push(r.id)
  }
  return { ok: true, ids, rows: rows.length }
}

/**
 * Whether a direct read of a candidate is this send's dispatch: it must name
 * this send-info (the one IBEX created for this quote, unique per send) and,
 * where it names an address, the approved one. Absence is "unidentified",
 * never a match.
 */
export function identifyDispatch(
  tx: unknown,
  expect: { sendInfoId: string; address: string },
):
  | { kind: "match"; facts: RecipientFacts }
  | { kind: "other" }
  | { kind: "unidentified"; reason: string }
  | { kind: "conflict"; reason: string } {
  const facts = readRecipientFacts(tx)
  if (!facts.ok) return { kind: "conflict", reason: facts.reason }
  const named = recipientFields(facts)
  if (named.sendInfoId === undefined)
    return { kind: "unidentified", reason: "no_send_info" }
  if (named.sendInfoId !== expect.sendInfoId) return { kind: "other" }
  if (named.address !== undefined && named.address !== expect.address.toLowerCase())
    return { kind: "conflict", reason: "address" }
  return { kind: "match", facts: named }
}

// ---------------------------------------------------------------------------
// Dispatch fee audit.

export function readDispatchFee(
  tx: unknown,
  contract: SendFeeContract | null,
): { raw: Record<string, string>; actualFeeMicro?: bigint } {
  const raw: Record<string, string> = {}
  if (!isRecord(tx)) return { raw }
  for (const k of ["networkFee", "onChainSendFee"])
    if (typeof tx[k] === "number" || typeof tx[k] === "string") raw[k] = String(tx[k])
  if (!contract) return { raw }
  let total = 0n
  for (const field of contract.fields) {
    const v = tx[field] === undefined ? 0n : exactUsdtMicro(tx[field])
    if (v === undefined) return { raw }
    total += v
  }
  return { raw, actualFeeMicro: total }
}

// ---------------------------------------------------------------------------
// Recipient proof (E7). A completed dispatch is final for Flash only when the
// transaction names this send's own send-info, the approved address where it
// names one, and an Ethereum transaction hash. Field names are the ones IBEX
// documents for the Transactions webhook (sendInfo.id,
// crypto.networkTransactionId); a direct read that lacks them proves nothing.

const ETH_TX_HASH = /^0x[0-9a-f]{64}$/

export type RecipientFacts = {
  sendInfoId?: string
  address?: string
  networkTransactionId?: string
}

/** Recipient facts named by a transaction body; conflicting copies refuse. */
export function recipientFields({
  sendInfoId,
  address,
  networkTransactionId,
}: RecipientFacts): RecipientFacts {
  return {
    ...(sendInfoId !== undefined ? { sendInfoId } : {}),
    ...(address !== undefined ? { address } : {}),
    ...(networkTransactionId !== undefined ? { networkTransactionId } : {}),
  }
}

export function readRecipientFacts(tx: unknown): Read<RecipientFacts> {
  if (!isRecord(tx)) return { ok: false, reason: "shape" }
  const sendInfo = isRecord(tx.sendInfo) ? tx.sendInfo : undefined
  const crypto = isRecord(tx.crypto) ? tx.crypto : undefined
  const data = sendInfo && isRecord(sendInfo.data) ? sendInfo.data : undefined
  const pick = (...vs: unknown[]): string | undefined | null => {
    const given = vs.filter((v) => v !== undefined && v !== null)
    if (!given.length) return undefined
    if (!given.every((v) => typeof v === "string")) return null
    const set = new Set((given as string[]).map((v) => v.toLowerCase()))
    return set.size === 1 ? (given[0] as string) : null
  }
  const sendInfoId = pick(sendInfo?.id, tx.cryptoSendInfosId)
  const address = pick(data?.address, crypto?.address)
  const hash = pick(crypto?.networkTransactionId, tx.networkTransactionId)
  if (sendInfoId === null) return { ok: false, reason: "send_info_conflict" }
  if (address === null) return { ok: false, reason: "address_conflict" }
  if (hash === null) return { ok: false, reason: "hash_conflict" }
  return {
    ok: true,
    ...(sendInfoId ? { sendInfoId } : {}),
    ...(address ? { address: address.toLowerCase() } : {}),
    ...(hash ? { networkTransactionId: hash.toLowerCase() } : {}),
  }
}

/** Whether a transaction shows any sign of reaching the chain. */
export const showsChainActivity = (facts: RecipientFacts) =>
  facts.networkTransactionId !== undefined

export function proveRecipient(
  facts: RecipientFacts,
  expect: { sendInfoId: string; address: string },
): Read<{ txHash: string }> {
  if (facts.sendInfoId !== expect.sendInfoId) return { ok: false, reason: "send_info" }
  if (facts.address !== undefined && facts.address !== expect.address.toLowerCase())
    return { ok: false, reason: "address" }
  const hash = facts.networkTransactionId
  if (!hash || !ETH_TX_HASH.test(hash)) return { ok: false, reason: "tx_hash" }
  return { ok: true, txHash: hash }
}

/** Merges recipient facts from two sources; any disagreement refuses. */
export function mergeRecipientFacts(
  a: RecipientFacts,
  b: RecipientFacts,
): Read<RecipientFacts> {
  const out: RecipientFacts = { ...a }
  for (const k of ["sendInfoId", "address", "networkTransactionId"] as const) {
    if (b[k] === undefined) continue
    if (out[k] !== undefined && out[k]!.toLowerCase() !== b[k]!.toLowerCase())
      return { ok: false, reason: `${k}_conflict` }
    out[k] = b[k]
  }
  return { ok: true, ...out }
}

// ---------------------------------------------------------------------------
// Signed IBEX Hub "Transactions" event for a crypto send (type 10). The body
// is a trigger only: it names the transaction and the send-info; the state is
// always read back from GET /transactions/{id}. The send info may sit at the
// top level or inside `transaction`; when given twice the ids must agree.

export type HubSendSignal =
  | {
      kind: "signal"
      transactionId: string
      sendInfoId: string
      /** Recipient facts the signed body names (address, chain hash). */
      facts?: RecipientFacts
    }
  | { kind: "ignore"; reason: string }
  | { kind: "reject"; reason: string }

export function readHubCryptoSendSignal(body: unknown): HubSendSignal {
  if (!isRecord(body) || body.event !== "Transactions")
    return { kind: "ignore", reason: "not_transactions" }
  const tx = body.transaction
  if (!isRecord(tx) || tx.transactionTypeId !== IBEX_CRYPTO_SEND_TYPE_ID)
    return { kind: "ignore", reason: "not_crypto_send" }
  if (typeof tx.id !== "string" || !ProviderIdRegex.test(tx.id))
    return { kind: "reject", reason: "transaction_id" }
  const given = [body.sendInfo, tx.sendInfo].filter((v) => v !== undefined)
  if (!given.length) return { kind: "ignore", reason: "no_send_info" }
  if (!given.every(isRecord)) return { kind: "reject", reason: "send_info_shape" }
  const ids = new Set(given.map((i) => (i as Record<string, unknown>).id))
  const [sendInfoId] = [...ids]
  if (
    ids.size !== 1 ||
    typeof sendInfoId !== "string" ||
    !ProviderIdRegex.test(sendInfoId)
  )
    return { kind: "reject", reason: "send_info_id" }
  const top = readRecipientFacts({
    sendInfo: body.sendInfo,
    crypto: body.crypto,
  })
  const inner = readRecipientFacts(tx)
  const facts =
    top.ok && inner.ok ? mergeRecipientFacts(top, inner) : top.ok ? inner : top
  if (!facts.ok) return { kind: "reject", reason: facts.reason }
  const named = recipientFields(facts)
  return { kind: "signal", transactionId: tx.id, sendInfoId, facts: named }
}
