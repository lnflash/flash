import type {
  LivePilotPolicy,
  PilotEvidence,
  ProductionPilot,
} from "@app/usdt-send/live-send"
import { parseEthereumAddress, parseUsdtMicro } from "@domain/usdt-send"
import {
  isWholeCents,
  LIVE_EVIDENCE,
  PRODUCTION_ACCOUNT_DAILY_CAP_MICRO,
  PRODUCTION_INVOICE_EXACTNESS_ACCEPTANCE,
  PRODUCTION_MARGIN_MICRO,
  PRODUCTION_MAX_CLEARING_RESERVE_MICRO,
  PRODUCTION_MIN_CLEARING_RESERVE_MICRO,
  PRODUCTION_MIN_MICRO,
  PRODUCTION_PILOT_AMOUNT_MICRO,
  PRODUCTION_PILOT_KIND,
  PRODUCTION_PILOT_MAX_TOTAL_MICRO,
  PRODUCTION_PILOT_MAX_TTL_MS,
  productionPilotDigest,
  sha256Hex,
  type ProductionAcceptance,
} from "@domain/usdt-send/live"

import type { LivePilotEnv, LivePilotRuntime } from "./live-config"

/**
 * Server configuration of production USDT Send. Nothing comes from a caller.
 * Anything missing, malformed, ambiguous or mixed with TEST settings resolves
 * to null and production USDT Send stays off.
 *
 * Runtime identity (immutable, passed in by the caller, never env):
 *   ibexEnvironment                         must be "production"
 *                                           (IbexConfig.environment). A sandbox
 *                                           runtime never resolves.
 *
 * Environment (the deployment knob; nothing escalates it):
 *   USDT_SEND_MODE=production               distinct from test-pilot, live, simulated
 *   USDT_SEND_PRODUCTION_ENVIRONMENT=production   explicit; never inferred
 *   USDT_SEND_PRODUCTION_STAGE              private-quote | pilot | general
 *   USDT_SEND_PRODUCTION_KILL               1 | true (USDT_SEND_LIVE_KILL too): no
 *                                           new quote, send, dispatch or unpaid
 *                                           refund; status, reads, the worker's
 *                                           reconciliation and webhooks continue
 *
 *   private-quote only (refused in any other stage):
 *     USDT_SEND_PRODUCTION_QUOTE_ACCOUNTS       exact Flash account ids
 *     USDT_SEND_PRODUCTION_QUOTE_DESTINATIONS   exact Ethereum addresses
 *   pilot and general:
 *     USDT_SEND_PRODUCTION_CLEARING_ACCOUNT_ID  dedicated production clearing account
 *     USDT_SEND_PRODUCTION_CLEARING_RESERVE_MIN reserve kept above A, whole cents,
 *                                               1.00 to 1000.00
 *   pilot only (refused in any other stage):
 *     USDT_SEND_PRODUCTION_PILOT                one JSON object, exactly these keys:
 *       kind               "flash-usdt-send-production-pilot:v1"
 *       environment        "production"
 *       ibexEnvironment    "production" (must equal the runtime's)
 *       accountId, walletId, address, clearingAccountId
 *       amount             "1.00"   net to the recipient
 *       maxTotal           ceiling on the customer's debit, whole cents, above
 *                          amount, at most "1.25"
 *       total              required: the exact total the owner approved after a
 *                          private quote showed it (whole cents, above amount,
 *                          at most maxTotal). Only a fresh quote on exactly
 *                          that total can be approved; empty refuses.
 *       approvalDigest     productionPilotDigest of those terms
 *       expiresAt          UTC "YYYY-MM-DDTHH:MM[:SS]Z", at most 24 h ahead
 *       ref                the owner's go, for the record
 *   general only (refused in any other stage):
 *     USDT_SEND_PRODUCTION_PILOT_EVIDENCE      one JSON object, exactly these keys:
 *       accountId, sendId                      the completed production pilot row
 *       receiveWalletId, receiveTransactionId  its payout's posted receive credit
 *     General admits nothing until production-admission.ts proves it from the
 *     store and IBEX; missing or malformed, general resolves (reads continue)
 *     but admits nothing.
 *
 * Recovery (resolveProductionRecovery): on production IBEX, whatever
 * USDT_SEND_MODE says, USDT_SEND_PRODUCTION_CLEARING_ACCOUNT_ID names the
 * trusted clearing account the worker and webhooks read back through.
 *
 * Fixed in code, not configuration: margin 0.01 on IBEX's estimate (one
 * upward rounding to whole cents), minimum 1.00, general per-account daily
 * gross cap 5.00 (fees included), pilot ceilings, and the executive's
 * acceptance (PRODUCTION_INVOICE_EXACTNESS_ACCEPTANCE).
 *
 * TEST settings are never honoured here: if USDT_SEND_LIVE_ENVIRONMENT,
 * USDT_SEND_LIVE_STAGE, USDT_SEND_SINGLE_TEST_PERMIT,
 * USDT_SEND_LIVE_APPROVED_DIGESTS or USDT_SEND_SIMULATION_ACCOUNTS is set, the
 * policy is off.
 */

const TEST_ONLY_KEYS = [
  "USDT_SEND_LIVE_ENVIRONMENT",
  "USDT_SEND_LIVE_STAGE",
  "USDT_SEND_SINGLE_TEST_PERMIT",
  "USDT_SEND_LIVE_APPROVED_DIGESTS",
  "USDT_SEND_SIMULATION_ACCOUNTS",
] as const

const DIGEST = /^[0-9a-f]{64}$/
const UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?Z$/
const PROVIDER_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/
const PILOT_KEYS = [
  "kind",
  "environment",
  "ibexEnvironment",
  "accountId",
  "walletId",
  "address",
  "amount",
  "maxTotal",
  "total",
  "clearingAccountId",
  "approvalDigest",
  "expiresAt",
  "ref",
].sort()

const set = (v: string | undefined) => (v ?? "").trim() !== ""
const list = (v: string | undefined) =>
  (v ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)

/**
 * USDT_SEND_PRODUCTION_PILOT, read strictly. undefined when unset; null when
 * set but not exactly one valid pilot.
 */
export function parseProductionPilot(
  raw: string | undefined,
  runtime: LivePilotRuntime,
  now: Date,
): ProductionPilot | null | undefined {
  if (!set(raw)) return undefined
  let v: unknown
  try {
    v = JSON.parse(raw as string)
  } catch {
    return null
  }
  if (typeof v !== "object" || v === null || Array.isArray(v)) return null
  const o = v as Record<string, unknown>
  if (JSON.stringify(Object.keys(o).sort()) !== JSON.stringify(PILOT_KEYS)) return null
  if (!Object.values(o).every((x) => typeof x === "string")) return null
  const t = o as Record<string, string>
  if (t.kind !== PRODUCTION_PILOT_KIND) return null
  if (t.environment !== "production" || t.ibexEnvironment !== "production") return null
  if (runtime.ibexEnvironment !== t.ibexEnvironment) return null
  for (const k of ["accountId", "walletId", "clearingAccountId", "ref"])
    if (!PROVIDER_ID.test(t[k])) return null
  if (new Set([t.accountId, t.walletId, t.clearingAccountId]).size !== 3) return null
  const address = parseEthereumAddress(t.address)
  if (!address) return null
  const amount = parseUsdtMicro(t.amount)
  const maxTotal = parseUsdtMicro(t.maxTotal)
  if (amount !== PRODUCTION_PILOT_AMOUNT_MICRO) return null
  if (
    maxTotal === undefined ||
    !isWholeCents(maxTotal) ||
    maxTotal <= amount ||
    maxTotal > PRODUCTION_PILOT_MAX_TOTAL_MICRO
  )
    return null
  // The exact total is always bound: one authorization, one known debit.
  const bound = parseUsdtMicro(t.total)
  if (bound === undefined || !isWholeCents(bound) || bound <= amount || bound > maxTotal)
    return null
  if (!UTC.test(t.expiresAt)) return null
  const expiresAt = new Date(t.expiresAt)
  if (Number.isNaN(expiresAt.getTime())) return null
  if (expiresAt.getTime() - now.getTime() > PRODUCTION_PILOT_MAX_TTL_MS) return null
  const terms = {
    accountId: t.accountId,
    walletId: t.walletId,
    address,
    amountMicro: amount.toString(),
    maxTotalMicro: maxTotal.toString(),
    boundTotalMicro: bound.toString(),
    clearingAccountId: t.clearingAccountId,
  }
  if (!DIGEST.test(t.approvalDigest) || productionPilotDigest(terms) !== t.approvalDigest)
    return null
  return Object.freeze({
    id: sha256Hex(
      [PRODUCTION_PILOT_KIND, t.approvalDigest, t.expiresAt, t.ref].join("|"),
    ),
    ref: t.ref,
    accountId: t.accountId,
    walletId: t.walletId,
    address,
    amountMicro: amount,
    maxTotalMicro: maxTotal,
    boundTotalMicro: bound,
    clearingAccountId: t.clearingAccountId,
    approvalDigest: t.approvalDigest,
    expiresAt,
  })
}

const EVIDENCE_KEYS = ["accountId", "receiveTransactionId", "receiveWalletId", "sendId"]

/**
 * USDT_SEND_PRODUCTION_PILOT_EVIDENCE, read strictly: which rows to check, not
 * whether they hold (production-admission.ts). undefined unless exactly valid.
 */
export function parsePilotEvidence(raw: string | undefined): PilotEvidence | undefined {
  if (!set(raw)) return undefined
  let v: unknown
  try {
    v = JSON.parse(raw as string)
  } catch {
    return undefined
  }
  if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined
  const o = v as Record<string, unknown>
  if (JSON.stringify(Object.keys(o).sort()) !== JSON.stringify(EVIDENCE_KEYS)) return
  if (
    !EVIDENCE_KEYS.every(
      (k) => typeof o[k] === "string" && PROVIDER_ID.test(o[k] as string),
    )
  )
    return undefined
  const t = o as Record<string, string>
  return Object.freeze({
    accountId: t.accountId,
    sendId: t.sendId,
    receiveWalletId: t.receiveWalletId,
    receiveTransactionId: t.receiveTransactionId,
  })
}

/**
 * Recovery only, for the worker and signed webhooks: on production IBEX,
 * whatever USDT_SEND_MODE and stage say (off, private quotes, a broken or
 * changed configuration), production rows already financed through the
 * trusted clearing account (USDT_SEND_PRODUCTION_CLEARING_ACCOUNT_ID) are read
 * back and their started legs settled. It admits nothing (killed, no scope)
 * and has no payment authority, so no debit, payout or refund starts. Without
 * a valid clearing account it can only record webhook deliveries. Null off
 * production IBEX: TEST rows are never touched here.
 */
export function resolveProductionRecovery(
  env: LivePilotEnv,
  runtime: LivePilotRuntime,
): LivePilotPolicy | null {
  if (runtime.ibexEnvironment !== "production") return null
  const raw = (env.USDT_SEND_PRODUCTION_CLEARING_ACCOUNT_ID ?? "").trim()
  return {
    stage: "quote-only",
    evidence: LIVE_EVIDENCE,
    fundedApproval: null,
    ...(PROVIDER_ID.test(raw) ? { clearingAccountId: raw } : {}),
    marginMicro: PRODUCTION_MARGIN_MICRO,
    minMicro: PRODUCTION_MIN_MICRO,
    maxTotalMicro: 0n,
    dailyMaxMicro: 0n,
    accounts: new Set<string>(),
    wallets: new Set<string>(),
    destinations: new Set<string>(),
    approvedDigests: new Set<string>(),
    killed: true,
    production: Object.freeze({
      stage: "recovery",
      acceptance: null,
      accountDailyCapMicro: 0n,
    }),
  }
}

export function resolveProductionUsdtSend(
  env: LivePilotEnv,
  runtime: LivePilotRuntime,
  now: Date = new Date(),
  acceptance: ProductionAcceptance | null = PRODUCTION_INVOICE_EXACTNESS_ACCEPTANCE,
): LivePilotPolicy | null {
  if ((env.USDT_SEND_MODE ?? "").trim().toLowerCase() !== "production") return null
  if (runtime.ibexEnvironment !== "production") return null
  if (env.USDT_SEND_PRODUCTION_ENVIRONMENT !== "production") return null
  if (TEST_ONLY_KEYS.some((k) => set(env[k]))) return null
  const stage = env.USDT_SEND_PRODUCTION_STAGE
  if (stage !== "private-quote" && stage !== "pilot" && stage !== "general") return null

  const killed = [env.USDT_SEND_PRODUCTION_KILL, env.USDT_SEND_LIVE_KILL].some((v) =>
    ["1", "true"].includes((v ?? "").trim().toLowerCase()),
  )
  const quoteAccounts = list(env.USDT_SEND_PRODUCTION_QUOTE_ACCOUNTS)
  const rawQuoteDestinations = list(env.USDT_SEND_PRODUCTION_QUOTE_DESTINATIONS)
  const pilotRaw = env.USDT_SEND_PRODUCTION_PILOT
  const evidenceRaw = env.USDT_SEND_PRODUCTION_PILOT_EVIDENCE
  // Pilot evidence belongs to general only.
  if (stage !== "general" && set(evidenceRaw)) return null

  const base = {
    evidence: LIVE_EVIDENCE,
    fundedApproval: null,
    marginMicro: PRODUCTION_MARGIN_MICRO,
    minMicro: PRODUCTION_MIN_MICRO,
    approvedDigests: new Set<string>(),
    killed,
  }

  if (stage === "private-quote") {
    // Previews only: no clearing account, reserve or pilot.
    if (set(pilotRaw)) return null
    const destinations = new Set(rawQuoteDestinations.map(parseEthereumAddress))
    if (
      quoteAccounts.length === 0 ||
      rawQuoteDestinations.length === 0 ||
      destinations.has(undefined)
    )
      return null
    return {
      ...base,
      stage: "quote-only",
      maxTotalMicro: PRODUCTION_ACCOUNT_DAILY_CAP_MICRO,
      dailyMaxMicro: PRODUCTION_ACCOUNT_DAILY_CAP_MICRO,
      accounts: new Set(quoteAccounts),
      wallets: new Set<string>(),
      destinations: destinations as Set<string>,
      production: Object.freeze({
        stage,
        acceptance,
        accountDailyCapMicro: PRODUCTION_ACCOUNT_DAILY_CAP_MICRO,
      }),
    }
  }

  // Allowlists belong to private-quote only; set elsewhere, they are a
  // scope this stage does not have.
  if (quoteAccounts.length || rawQuoteDestinations.length) return null
  const clearingAccountId = (env.USDT_SEND_PRODUCTION_CLEARING_ACCOUNT_ID ?? "").trim()
  const reserve = parseUsdtMicro(env.USDT_SEND_PRODUCTION_CLEARING_RESERVE_MIN ?? "")
  if (
    !PROVIDER_ID.test(clearingAccountId) ||
    reserve === undefined ||
    !isWholeCents(reserve) ||
    reserve < PRODUCTION_MIN_CLEARING_RESERVE_MICRO ||
    reserve > PRODUCTION_MAX_CLEARING_RESERVE_MICRO
  )
    return null

  if (stage === "general") {
    if (set(pilotRaw)) return null
    const pilotEvidence = parsePilotEvidence(evidenceRaw)
    return {
      ...base,
      stage: "funded",
      clearingAccountId,
      clearingFloatMinMicro: reserve,
      maxTotalMicro: PRODUCTION_ACCOUNT_DAILY_CAP_MICRO,
      dailyMaxMicro: PRODUCTION_ACCOUNT_DAILY_CAP_MICRO,
      accounts: new Set<string>(),
      wallets: new Set<string>(),
      destinations: new Set<string>(),
      production: Object.freeze({
        stage,
        acceptance,
        ...(pilotEvidence ? { pilotEvidence } : {}),
        accountDailyCapMicro: PRODUCTION_ACCOUNT_DAILY_CAP_MICRO,
      }),
    }
  }

  // pilot: the pilot is the whole scope.
  const pilot = parseProductionPilot(pilotRaw, runtime, now)
  if (!pilot || pilot.clearingAccountId !== clearingAccountId) return null
  return {
    ...base,
    stage: "funded",
    clearingAccountId,
    clearingFloatMinMicro: reserve,
    maxTotalMicro: pilot.maxTotalMicro,
    dailyMaxMicro: pilot.maxTotalMicro,
    accounts: new Set([pilot.accountId]),
    wallets: new Set([pilot.walletId]),
    destinations: new Set([pilot.address]),
    production: Object.freeze({
      stage,
      acceptance,
      pilot,
      accountDailyCapMicro: pilot.maxTotalMicro,
    }),
  }
}
