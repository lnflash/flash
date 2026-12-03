import type { LivePilotPolicy, SingleTestPermit } from "@app/usdt-send/live-send"
import { parseEthereumAddress, parseUsdtMicro } from "@domain/usdt-send"
import {
  FUNDED_STAGE_APPROVAL,
  isWholeCents,
  LIVE_EVIDENCE,
  liveApprovalDigest,
  SINGLE_TEST_PERMIT_AMOUNT_MICRO,
  SINGLE_TEST_PERMIT_KIND,
  SINGLE_TEST_PERMIT_MAX_TOTAL_MICRO,
  SINGLE_TEST_PERMIT_MAX_TTL_MS,
  singleTestPermitId,
} from "@domain/usdt-send/live"

/**
 * Server configuration of the restricted live TEST pilot. Nothing comes from a
 * caller. Anything missing, malformed or outside the pilot ceilings resolves
 * to null and the pilot stays off.
 *
 * Runtime identity (immutable, passed in by the caller, never env):
 *   ibexEnvironment                       must be "sandbox" (IbexConfig.environment).
 *                                         The TEST cluster runs NETWORK=mainnet, so
 *                                         the Bitcoin network is not the signal
 *                                         (see services/alerts/env-label.ts). A
 *                                         production IBEX environment never resolves.
 *
 * Environment:
 *   USDT_SEND_MODE=test-pilot             distinct from `live` and `simulated`
 *   USDT_SEND_LIVE_ENVIRONMENT=test       explicit; never inferred
 *   USDT_SEND_LIVE_STAGE                  quote-only | funded
 *   USDT_SEND_LIVE_ACCOUNTS               exact Flash account ids
 *   USDT_SEND_LIVE_WALLETS                exact USDT wallet ids of those accounts
 *   USDT_SEND_LIVE_DESTINATIONS           exact Ethereum addresses
 *   USDT_SEND_LIVE_MARGIN                 TEST margin on IBEX's estimate, whole cents
 *   USDT_SEND_LIVE_MAX_TOTAL              per-send cap on the customer's total
 *   USDT_SEND_LIVE_DAILY_MAX              pilot-wide daily cap on totals
 *   USDT_SEND_LIVE_KILL                   1 | true stops new quotes, sends, dispatches
 *                                         and unpaid refunds; reads continue
 *
 * Funded stage only (ignored, and never required, for quote-only):
 *   USDT_SEND_CLEARING_ACCOUNT_ID         dedicated Flash TEST clearing account
 *   USDT_SEND_LIVE_CLEARING_FLOAT_MIN     clearing balance kept above A at dispatch
 *   USDT_SEND_LIVE_APPROVED_DIGESTS       owner-approved transfer digests (sha256)
 *
 * Funded sends also need every code-level evidence gate (LIVE_EVIDENCE) and the
 * executive's approval recorded in code (FUNDED_STAGE_APPROVAL). Configuration
 * opens neither; until both are open a `funded` stage starts read-only.
 *
 * Single-transfer TEST permit (funded stage only, optional):
 *   USDT_SEND_SINGLE_TEST_PERMIT          one JSON object, exactly these keys:
 *     kind               "flash-usdt-send-single-test-permit:v1"
 *     environment        "test"
 *     ibexEnvironment    "sandbox" (must equal the runtime's)
 *     accountId, walletId, address, clearingAccountId
 *                        the one account, wallet, recipient and clearing
 *                        account; the allowlists and clearing account above
 *                        must be exactly these
 *     amount             "1.00"   what the recipient gets
 *     total              T, whole cents, above amount, at most 1.25
 *     approvalDigest     liveApprovalDigest of those terms (the owner's go)
 *     expiresAt          UTC "YYYY-MM-DDTHH:MM[:SS]Z", at most 24 h ahead
 *     ref                the owner's go, for the record
 *   It opens that one transfer only and proves no evidence gate. Set but
 *   invalid, or beside any other approved digest, the pilot stays off.
 */
export type LivePilotEnv = Record<string, string | undefined>
export type LivePilotRuntime = Readonly<{ ibexEnvironment: unknown }>

// Ceilings no configuration can exceed during the pilot.
export const PILOT_MAX_TOTAL_MICRO = 100_000_000n
export const PILOT_DAILY_MAX_MICRO = 500_000_000n
export const PILOT_MAX_MARGIN_MICRO = 10_000_000n
export const PILOT_MIN_MICRO = 1_000_000n // IBEX guide: USDT minimum send 1

const DIGEST = /^[0-9a-f]{64}$/
const UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?Z$/
const PROVIDER_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/
const PERMIT_KEYS = [
  "kind",
  "environment",
  "ibexEnvironment",
  "accountId",
  "walletId",
  "address",
  "amount",
  "total",
  "clearingAccountId",
  "approvalDigest",
  "expiresAt",
  "ref",
].sort()

const list = (v: string | undefined) =>
  (v ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)

const cents = (v: string | undefined, max: bigint): bigint | undefined => {
  const m = parseUsdtMicro(v ?? "")
  return m !== undefined && isWholeCents(m) && m <= max ? m : undefined
}

/**
 * USDT_SEND_SINGLE_TEST_PERMIT, read strictly. undefined when unset; null when
 * set but not exactly one valid permit (the pilot then stays off).
 */
export function parseSingleTestPermit(
  raw: string | undefined,
  runtime: LivePilotRuntime,
  now: Date,
): SingleTestPermit | null | undefined {
  if (raw === undefined || raw.trim() === "") return undefined
  let v: unknown
  try {
    v = JSON.parse(raw)
  } catch {
    return null
  }
  // One object: an array, or any extra or missing key, is a wrong scope.
  if (typeof v !== "object" || v === null || Array.isArray(v)) return null
  const o = v as Record<string, unknown>
  if (JSON.stringify(Object.keys(o).sort()) !== JSON.stringify(PERMIT_KEYS)) return null
  if (!Object.values(o).every((x) => typeof x === "string")) return null
  const t = o as Record<string, string>
  if (t.kind !== SINGLE_TEST_PERMIT_KIND) return null
  if (t.environment !== "test" || t.ibexEnvironment !== "sandbox") return null
  if (runtime.ibexEnvironment !== t.ibexEnvironment) return null
  for (const k of ["accountId", "walletId", "clearingAccountId", "ref"])
    if (!PROVIDER_ID.test(t[k])) return null
  if (new Set([t.accountId, t.walletId, t.clearingAccountId]).size !== 3) return null
  const address = parseEthereumAddress(t.address)
  if (!address) return null
  const amount = parseUsdtMicro(t.amount)
  const total = parseUsdtMicro(t.total)
  if (amount !== SINGLE_TEST_PERMIT_AMOUNT_MICRO) return null
  if (
    total === undefined ||
    !isWholeCents(total) ||
    total <= amount ||
    total > SINGLE_TEST_PERMIT_MAX_TOTAL_MICRO
  )
    return null
  if (!UTC.test(t.expiresAt)) return null
  const expiresAt = new Date(t.expiresAt)
  if (Number.isNaN(expiresAt.getTime())) return null
  if (expiresAt.getTime() - now.getTime() > SINGLE_TEST_PERMIT_MAX_TTL_MS) return null
  const terms = {
    accountId: t.accountId,
    walletId: t.walletId,
    address,
    amountMicro: amount.toString(),
    totalMicro: total.toString(),
    clearingAccountId: t.clearingAccountId,
  }
  // The existing exact approval digest, recomputed: the owner's go binds these terms.
  if (!DIGEST.test(t.approvalDigest) || liveApprovalDigest(terms) !== t.approvalDigest)
    return null
  return Object.freeze({
    id: singleTestPermitId({
      ...terms,
      approvalDigest: t.approvalDigest,
      expiresAt: t.expiresAt,
      ref: t.ref,
    }),
    ref: t.ref,
    accountId: t.accountId,
    walletId: t.walletId,
    address,
    amountMicro: amount,
    totalMicro: total,
    clearingAccountId: t.clearingAccountId,
    approvalDigest: t.approvalDigest,
    expiresAt,
  })
}

const only = (set: Set<string | undefined>, value: string) =>
  set.size === 1 && set.has(value)

export function resolveLivePilot(
  env: LivePilotEnv,
  runtime: LivePilotRuntime,
  now: Date = new Date(),
): LivePilotPolicy | null {
  if ((env.USDT_SEND_MODE ?? "").trim().toLowerCase() !== "test-pilot") return null
  if (runtime.ibexEnvironment !== "sandbox") return null
  if (env.USDT_SEND_LIVE_ENVIRONMENT !== "test") return null
  const stage = env.USDT_SEND_LIVE_STAGE
  if (stage !== "quote-only" && stage !== "funded") return null

  const accounts = new Set(list(env.USDT_SEND_LIVE_ACCOUNTS))
  const wallets = new Set(list(env.USDT_SEND_LIVE_WALLETS))
  const rawDestinations = list(env.USDT_SEND_LIVE_DESTINATIONS)
  const destinations = new Set(rawDestinations.map(parseEthereumAddress))
  if (
    accounts.size === 0 ||
    wallets.size === 0 ||
    rawDestinations.length === 0 ||
    destinations.has(undefined)
  )
    return null

  const marginMicro = cents(env.USDT_SEND_LIVE_MARGIN, PILOT_MAX_MARGIN_MICRO)
  const maxTotalMicro = cents(env.USDT_SEND_LIVE_MAX_TOTAL, PILOT_MAX_TOTAL_MICRO)
  const dailyMaxMicro = cents(env.USDT_SEND_LIVE_DAILY_MAX, PILOT_DAILY_MAX_MICRO)
  if (
    marginMicro === undefined ||
    maxTotalMicro === undefined ||
    dailyMaxMicro === undefined ||
    maxTotalMicro < PILOT_MIN_MICRO ||
    dailyMaxMicro < maxTotalMicro
  )
    return null

  const common = {
    evidence: LIVE_EVIDENCE,
    fundedApproval: FUNDED_STAGE_APPROVAL,
    marginMicro,
    minMicro: PILOT_MIN_MICRO,
    maxTotalMicro,
    dailyMaxMicro,
    accounts,
    wallets,
    destinations: destinations as Set<string>,
    killed: ["1", "true"].includes((env.USDT_SEND_LIVE_KILL ?? "").trim().toLowerCase()),
  }
  const permit = parseSingleTestPermit(env.USDT_SEND_SINGLE_TEST_PERMIT, runtime, now)
  // A permit is for a funded stage only; invalid, or set anywhere else: off.
  if (permit === null || (permit && stage !== "funded")) return null

  if (stage === "quote-only")
    // No clearing account, float or approvals: quote-only cannot move money
    // and must not need anything that only a funded send uses.
    return { ...common, stage, approvedDigests: new Set<string>() }

  const clearingAccountId = (env.USDT_SEND_CLEARING_ACCOUNT_ID ?? "").trim()
  const clearingFloatMinMicro = cents(
    env.USDT_SEND_LIVE_CLEARING_FLOAT_MIN,
    PILOT_DAILY_MAX_MICRO,
  )
  if (
    !clearingAccountId ||
    wallets.has(clearingAccountId) ||
    accounts.has(clearingAccountId) ||
    clearingFloatMinMicro === undefined
  )
    return null
  if (!permit)
    return {
      ...common,
      stage,
      clearingAccountId,
      clearingFloatMinMicro,
      approvedDigests: new Set(
        list(env.USDT_SEND_LIVE_APPROVED_DIGESTS).filter((d) => DIGEST.test(d)),
      ),
    }

  // The permit's scope is the whole pilot's scope: one account, wallet,
  // recipient, clearing account and approval; caps no wider than its total.
  if (
    !only(accounts, permit.accountId) ||
    !only(wallets, permit.walletId) ||
    !only(destinations, permit.address) ||
    clearingAccountId !== permit.clearingAccountId ||
    list(env.USDT_SEND_LIVE_APPROVED_DIGESTS).some((d) => d !== permit.approvalDigest) ||
    maxTotalMicro < permit.totalMicro
  )
    return null
  return {
    ...common,
    stage,
    clearingAccountId,
    clearingFloatMinMicro,
    maxTotalMicro: permit.totalMicro,
    dailyMaxMicro: permit.totalMicro,
    approvedDigests: new Set([permit.approvalDigest]),
    permit,
  }
}
