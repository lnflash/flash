import type { LivePilotPolicy, ProductionPilot } from "@app/usdt-send/live-send"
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
 *       total              "" (the customer approves whatever exact total the
 *                          fresh quote shows, up to maxTotal) or an exact total
 *                          bound after a private quote (whole cents, above
 *                          amount, at most maxTotal; only a fresh quote on
 *                          exactly that total can be approved)
 *       approvalDigest     productionPilotDigest of those terms
 *       expiresAt          UTC "YYYY-MM-DDTHH:MM[:SS]Z", at most 24 h ahead
 *       ref                the owner's go, for the record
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
  let bound: bigint | undefined
  if (t.total !== "") {
    bound = parseUsdtMicro(t.total)
    if (bound === undefined || !isWholeCents(bound) || bound <= amount || bound > maxTotal)
      return null
  }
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
    boundTotalMicro: bound === undefined ? "" : bound.toString(),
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
    ...(bound !== undefined ? { boundTotalMicro: bound } : {}),
    clearingAccountId: t.clearingAccountId,
    approvalDigest: t.approvalDigest,
    expiresAt,
  })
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
