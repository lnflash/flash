import { authorizeSend } from "@app/payments/authorize-send"
import { ethereumRecipientVerifier } from "@app/usdt-send/chain-proof"
import {
  asUsdtSendService,
  LiveIbexPort,
  liveFundedOpen,
  LivePilotPolicy,
  livePilotMovesMoney,
  liveReconciles,
  LiveSendStore,
  productionMovesMoney,
  usdtLiveSendService,
  UsdtLiveSendService,
} from "@app/usdt-send/live-send"
import { usdtSendLiveWorker, UsdtSendLiveWorker } from "@app/usdt-send/live-worker"
import { productionAdmitted } from "@app/usdt-send/production-admission"
import {
  Capability,
  UsdtSendError,
  UsdtSendProvider,
  UsdtSendPublicService,
  usdtSendService,
} from "@app/usdt-send/send"
import { IbexConfig } from "@config"
import { AccountStatus } from "@domain/accounts"
import {
  CouldNotFindWalletFromIdError,
  IntraledgerLimitsExceededError,
  WithdrawalLimitsExceededError,
} from "@domain/errors"
import { InvalidSendAmountError } from "@domain/payments/errors"
import { RateLimitConfig } from "@domain/rate-limit"
import { RateLimiterExceededError } from "@domain/rate-limit/errors"
import { WalletCurrency } from "@domain/shared"
import { USDTAmount } from "@domain/shared/MoneyAmount"
import { missingEvidence } from "@domain/usdt-send/live"
import { WalletType } from "@domain/wallets"
import Ibex from "@services/ibex/client"
import { IbexError } from "@services/ibex/errors"
import { baseLogger } from "@services/logger"
import { flashEthereumRpc } from "@services/pos-usdt-checkout/ethereum"
import { AccountsRepository } from "@services/mongoose"
import { WalletsRepository } from "@services/mongoose/wallets"
import { consumeLimiter } from "@services/rate-limit"

import { ibexLiveUsdtSendPort } from "./ibex-live-adapter"
import { ibexUsdtSendProvider } from "./ibex-provider"
import { LivePilotEnv, LivePilotRuntime, resolveLivePilot } from "./live-config"
import { resolveProductionRecovery, resolveProductionUsdtSend } from "./production-config"
import { simulatedUsdtSendProvider } from "./simulated-provider"
import {
  mongoLiveUsdtSendStore,
  mongoUsdtSendStore,
  simulatedDebitedMicro,
} from "./store"

const logger = baseLogger.child({ module: "usdt-send" })

/**
 * Server configuration (env only; nothing comes from a caller):
 *
 *   USDT_SEND_MODE                   off (default) | simulated | live
 *   USDT_SEND_SIMULATION_ACCOUNTS    comma-separated Flash account ids that see
 *                                    the simulation; everyone else: UNAVAILABLE
 *
 * `simulated` is refused when NETWORK=mainnet. `live` uses the IBEX adapter,
 * which is fail-closed (PROVIDER_CONTRACT_UNVERIFIED) until the provider gap
 * in docs/usdt-send.md is closed. `test-pilot` is the restricted live TEST
 * pilot (live-config.ts); unset or incomplete pilot configuration is off.
 */
export type UsdtSendEnv = {
  USDT_SEND_MODE?: string
  USDT_SEND_SIMULATION_ACCOUNTS?: string
  NETWORK?: string
}

export type ResolvedMode = "off" | "simulated" | "live"

export function resolveUsdtSendMode(
  env: UsdtSendEnv,
  runtime?: LivePilotRuntime,
): {
  mode: ResolvedMode
  simulationAccounts: Set<string>
} {
  const raw = (env.USDT_SEND_MODE ?? "off").trim().toLowerCase()
  const simulationAccounts = new Set(
    (env.USDT_SEND_SIMULATION_ACCOUNTS ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  )
  if (raw === "live") return { mode: "live", simulationAccounts: new Set() }
  if (raw === "simulated") {
    // Simulated data never runs against a production IBEX environment.
    if (
      runtime?.ibexEnvironment === "production" ||
      !["regtest", "testnet", "signet"].includes(env.NETWORK ?? "") ||
      simulationAccounts.size === 0
    )
      return { mode: "off", simulationAccounts: new Set() }
    return { mode: "simulated", simulationAccounts }
  }
  return { mode: "off", simulationAccounts: new Set() }
}

const disabledProvider: UsdtSendProvider = {
  simulated: false,
  capability: async (): Promise<Capability> => ({ available: false, reason: "DISABLED" }),
  quoteFee: async () => undefined,
  balanceMicro: async () => 0n,
  submit: async () => ({ kind: "rejected", reason: "disabled" }),
  // Live sends made earlier stay readable; none exist while live is unverified.
  read: async () => ({ kind: "unavailable" }),
}

async function usdtWalletOf(accountId: string): Promise<string | undefined> {
  const wallets = await WalletsRepository().listByAccountId(accountId as AccountId)
  if (wallets instanceof Error) throw new UsdtSendError("TEMPORARILY_UNAVAILABLE")
  return wallets.find(
    (w) => w.currency === WalletCurrency.Usdt && w.type === WalletType.Checking,
  )?.id
}

async function limit(accountId: string, op: "quote" | "submit") {
  const result = await consumeLimiter({
    rateLimitConfig:
      op === "quote"
        ? RateLimitConfig.usdtSendQuotePerAccount
        : RateLimitConfig.usdtSendSubmitPerAccount,
    keyToConsume: accountId as AccountId,
  })
  if (result instanceof RateLimiterExceededError) throw new UsdtSendError("RATE_LIMITED")
  if (result instanceof Error) throw new UsdtSendError("TEMPORARILY_UNAVAILABLE")
}

const report = (event: string, data: Record<string, unknown>) =>
  logger.warn({ event, ...data }, "usdt-send")

const store = mongoUsdtSendStore()
const simulated = simulatedUsdtSendProvider({ debitedMicro: simulatedDebitedMicro })
const live = ibexUsdtSendProvider({
  getTransaction: Ibex.getCryptoSendTransaction,
  report,
})

// --- live TEST pilot (USDT_SEND_MODE=test-pilot; see live-config.ts) -------

// Built on first use, so nothing changes for the other modes.
let livePorts: { store: LiveSendStore; ibex: LiveIbexPort } | undefined
const livePortsOnce = () =>
  (livePorts ??= { store: mongoLiveUsdtSendStore(), ibex: ibexLiveUsdtSendPort() })

function guardError(error: Error): UsdtSendError {
  if (
    error instanceof WithdrawalLimitsExceededError ||
    error instanceof IntraledgerLimitsExceededError
  )
    return new UsdtSendError("ABOVE_MAXIMUM")
  if (error instanceof InvalidSendAmountError) return new UsdtSendError("INVALID_AMOUNT")
  if (/RateLimit|TooMany/i.test(error.constructor.name))
    return new UsdtSendError("RATE_LIMITED")
  return new UsdtSendError("TEMPORARILY_UNAVAILABLE")
}

/** The normal send guard and wallet policy, on the customer's total T. */
async function authorizeLiveSend(
  accountId: string,
  walletId: string,
  totalMicro: bigint,
) {
  const account = await AccountsRepository().findById(accountId as AccountId)
  if (account instanceof Error) throw new UsdtSendError("TEMPORARILY_UNAVAILABLE")
  if (account.status !== AccountStatus.Active) throw new UsdtSendError("UNAVAILABLE")
  const authorized = await authorizeSend({
    senderAccount: account,
    senderWalletId: walletId as WalletId,
    // T is whole cents by construction (live-send.ts quote rules).
    amount: { currency: "USD", cents: (totalMicro / 10_000n).toString() },
    kind: "usdt-send",
  })
  if (authorized instanceof Error) throw guardError(authorized)
}

/**
 * Production eligibility: an active account, and the wallet is its own USDT
 * checking wallet, readable as a USDT account through Flash's own production
 * IBEX organization credential (Flash creates every customer wallet in that
 * organization; the clearing account is excluded by live-send.ts). Refusal is
 * false; an infrastructure failure is TEMPORARILY_UNAVAILABLE.
 */
async function productionEligibleWallet(
  accountId: string,
  walletId: string,
): Promise<boolean> {
  const account = await AccountsRepository().findById(accountId as AccountId)
  if (account instanceof Error) throw new UsdtSendError("TEMPORARILY_UNAVAILABLE")
  if (account.status !== AccountStatus.Active) return false
  const wallets = await WalletsRepository().listByAccountId(accountId as AccountId)
  if (wallets instanceof Error) throw new UsdtSendError("TEMPORARILY_UNAVAILABLE")
  const own = wallets.find((w) => w.id === walletId)
  if (!own || own.currency !== WalletCurrency.Usdt || own.type !== WalletType.Checking)
    return false
  const details = await Ibex.getAccountDetails(
    walletId as IbexAccountId,
    WalletCurrency.Usdt,
  )
  if (details instanceof IbexError) throw new UsdtSendError("TEMPORARILY_UNAVAILABLE")
  return details.id === walletId && details.balance instanceof USDTAmount
}

// The process's IBEX environment, read once from the loaded config. It is the
// runtime identity: only "sandbox" (TEST) can resolve a TEST pilot, and only
// "production" can resolve production USDT Send.
const PILOT_RUNTIME: LivePilotRuntime = Object.freeze({
  ibexEnvironment: IbexConfig?.environment,
})

const modeOf = (env: LivePilotEnv) => (env.USDT_SEND_MODE ?? "").trim().toLowerCase()
const isLiveMode = (env: LivePilotEnv) =>
  modeOf(env) === "test-pilot" || modeOf(env) === "production"

/** The policy for this environment's mode: the TEST pilot or production. */
const resolveLive = (env: LivePilotEnv, runtime: LivePilotRuntime) =>
  modeOf(env) === "production"
    ? resolveProductionUsdtSend(env, runtime)
    : resolveLivePilot(env, runtime)

const reportPrefix = (policy: LivePilotPolicy) =>
  policy.production ? "usdt_send_production" : "live_pilot"

/**
 * The recipient check before COMPLETED, on the POS observer's configured RPC.
 * Only a policy that reconciles gets one (recovery included); unset, nothing
 * completes.
 */
const liveChain = (policy: LivePilotPolicy) => {
  if (!liveReconciles(policy)) return undefined
  const rpc = flashEthereumRpc(process.env)
  return rpc ? ethereumRecipientVerifier(rpc) : undefined
}

/** A Flash customer wallet is never the production clearing account. */
async function isCustomerWallet(id: string): Promise<boolean> {
  const found = await WalletsRepository().findById(id as WalletId)
  if (found instanceof CouldNotFindWalletFromIdError) return false
  if (found instanceof Error) throw found
  return true
}

async function transactionNetworkId(id: string): Promise<string | undefined> {
  const found = await Ibex.getTransactionNetworkId(id)
  if (found instanceof IbexError) throw found
  return found
}

/** Production pilot/general admission, read afresh on every admission. */
const admissionFor = (policy: LivePilotPolicy) => () => {
  const { store, ibex } = livePortsOnce()
  return productionAdmitted(policy, {
    getSend: (accountId, id) => store.getSend(accountId, id),
    transactionDetails: (id) => ibex.transactionDetails(id),
    transactionNetworkId,
    isCustomerWallet,
  })
}

const liveService = (policy: LivePilotPolicy) =>
  usdtLiveSendService({
    ...livePortsOnce(),
    chain: liveChain(policy),
    policy,
    usdtWalletOf,
    limit,
    authorize: authorizeLiveSend,
    ...(policy.production ? { eligibleWallet: productionEligibleWallet } : {}),
    ...(productionMovesMoney(policy)
      ? { productionAdmission: admissionFor(policy) }
      : {}),
    report: (event, data) => report(`${reportPrefix(policy)}.${event}`, data),
  })

/**
 * The policy the worker and signed webhooks reconcile under: the configured
 * one when it reconciles, otherwise production recovery (production IBEX
 * only, whatever USDT_SEND_MODE says). Recovery starts no debit, payout or
 * refund; it reads back production sends already financed through the
 * trusted clearing account. Null: nothing to reconcile here.
 */
const reconcilePolicy = (env: LivePilotEnv, runtime: LivePilotRuntime) => {
  const policy = resolveLive(env, runtime)
  if (policy && liveReconciles(policy)) return policy
  return resolveProductionRecovery(env, runtime)
}

const buildPilot = (env: LivePilotEnv, runtime: LivePilotRuntime) => {
  const policy = resolveLive(env, runtime)
  return policy ? liveService(policy) : null
}

// Resolved once per process from its own environment. Startup is read-only
// unless every code gate and the executive approval are open.
let startupPilot: { service: UsdtLiveSendService | null } | undefined
function processPilot(): UsdtLiveSendService | null {
  if (startupPilot) return startupPilot.service
  const policy = resolveLive(process.env, PILOT_RUNTIME)
  startupPilot = { service: policy ? liveService(policy) : null }
  if (policy?.production)
    logger.warn(
      {
        event: "usdt_send_production.startup",
        stage: policy.production.stage,
        movesMoney: livePilotMovesMoney(policy),
        killed: policy.killed,
        acceptance: policy.production.acceptance,
        pilot: policy.production.pilot
          ? {
              id: policy.production.pilot.id,
              ref: policy.production.pilot.ref,
              approvalDigest: policy.production.pilot.approvalDigest,
              expiresAt: policy.production.pilot.expiresAt.toISOString(),
            }
          : null,
      },
      "usdt-send",
    )
  else if (policy)
    logger.warn(
      {
        event: "live_pilot.startup",
        stage: policy.stage,
        fundedOpen: liveFundedOpen(policy),
        // Opens one transfer; proves nothing (LIVE_EVIDENCE is unchanged).
        singleTestPermit: policy.permit
          ? {
              id: policy.permit.id,
              ref: policy.permit.ref,
              expiresAt: policy.permit.expiresAt.toISOString(),
            }
          : null,
        missingEvidence: missingEvidence(policy.evidence),
        executiveApproval: policy.fundedApproval !== null,
      },
      "usdt-send",
    )
  return startupPilot.service
}

/** The live pilot service when configured, else null. */
export function usdtSendLivePilot(
  env?: LivePilotEnv,
  runtime: LivePilotRuntime = PILOT_RUNTIME,
): UsdtLiveSendService | null {
  return env === undefined ? processPilot() : buildPilot(env, runtime)
}

let startupReconciler: { service: UsdtLiveSendService | null } | undefined
/**
 * The service a signed IBEX Hub crypto send is recorded and reconciled with:
 * the reconciling policy's (recovery included, on production IBEX whatever
 * USDT_SEND_MODE says), else the configured live service (a TEST quote-only
 * pilot still records), else null (nothing here can hold such a send).
 */
export function usdtSendHubService(
  env?: LivePilotEnv,
  runtime: LivePilotRuntime = PILOT_RUNTIME,
): UsdtLiveSendService | null {
  const build = (e: LivePilotEnv, r: LivePilotRuntime) => {
    const policy = reconcilePolicy(e, r)
    return policy ? liveService(policy) : null
  }
  if (env !== undefined) return build(env, runtime) ?? usdtSendLivePilot(env, runtime)
  startupReconciler ??= { service: build(process.env, PILOT_RUNTIME) }
  return startupReconciler.service ?? processPilot()
}

/**
 * The live worker (src/servers/usdt-send-live-worker.ts), or why it stays
 * idle. Only a policy that reconciles gets one: TEST while it can move money;
 * production also as recovery, independent of USDT_SEND_MODE, on production
 * IBEX with the trusted clearing account configured. Off, TEST quote-only and
 * locked TEST stages make no background provider call.
 */
export function usdtSendLiveWorkerFor(
  env: LivePilotEnv = process.env,
  runtime: LivePilotRuntime = PILOT_RUNTIME,
):
  | { ok: true; worker: UsdtSendLiveWorker }
  | { ok: false; reason: "off" | "quote_only" | "funded_locked" } {
  const policy = reconcilePolicy(env, runtime)
  if (!policy) {
    const configured = resolveLive(env, runtime)
    if (!configured) return { ok: false, reason: "off" }
    return {
      ok: false,
      reason: configured.stage === "quote-only" ? "quote_only" : "funded_locked",
    }
  }
  // Production recovery without a valid clearing account: nothing to read through.
  if (!liveReconciles(policy)) return { ok: false, reason: "off" }
  const workerReport = (event: string, data: Record<string, unknown>) =>
    report(`${reportPrefix(policy)}.${event}`, data)
  const service = liveService(policy)
  return {
    ok: true,
    worker: usdtSendLiveWorker({
      service,
      store: livePortsOnce().store,
      policy,
      report: workerReport,
    }),
  }
}

/** The service bound to the provider this account may use. */
export function usdtSendFor(
  accountId: string,
  env: UsdtSendEnv & LivePilotEnv = process.env,
  runtime: LivePilotRuntime = PILOT_RUNTIME,
): UsdtSendPublicService {
  if (isLiveMode(env)) {
    // test-pilot or production: its own resolver, else off (never another mode).
    const pilot =
      env === process.env && runtime === PILOT_RUNTIME
        ? processPilot()
        : buildPilot(env, runtime)
    return pilot
      ? asUsdtSendService(pilot)
      : usdtSendService({
          store,
          provider: disabledProvider,
          usdtWalletOf,
          limit,
          report,
        })
  }
  const { mode, simulationAccounts } = resolveUsdtSendMode(env, runtime)
  const provider =
    mode === "simulated" && simulationAccounts.has(accountId)
      ? simulated
      : mode === "live"
        ? live
        : disabledProvider
  return usdtSendService({ store, provider, usdtWalletOf, limit, report })
}
