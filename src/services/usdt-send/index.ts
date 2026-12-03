import { authorizeSend } from "@app/payments/authorize-send"
import { ethereumRecipientVerifier } from "@app/usdt-send/chain-proof"
import {
  asUsdtSendService,
  LiveIbexPort,
  liveFundedOpen,
  LivePilotPolicy,
  livePilotMovesMoney,
  LiveSendStore,
  usdtLiveSendService,
  UsdtLiveSendService,
} from "@app/usdt-send/live-send"
import { usdtSendLiveWorker, UsdtSendLiveWorker } from "@app/usdt-send/live-worker"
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
  IntraledgerLimitsExceededError,
  WithdrawalLimitsExceededError,
} from "@domain/errors"
import { InvalidSendAmountError } from "@domain/payments/errors"
import { RateLimitConfig } from "@domain/rate-limit"
import { RateLimiterExceededError } from "@domain/rate-limit/errors"
import { WalletCurrency } from "@domain/shared"
import { missingEvidence } from "@domain/usdt-send/live"
import { WalletType } from "@domain/wallets"
import Ibex from "@services/ibex/client"
import { baseLogger } from "@services/logger"
import { flashEthereumRpc } from "@services/pos-usdt-checkout/ethereum"
import { AccountsRepository } from "@services/mongoose"
import { WalletsRepository } from "@services/mongoose/wallets"
import { consumeLimiter } from "@services/rate-limit"

import { ibexLiveUsdtSendPort } from "./ibex-live-adapter"
import { ibexUsdtSendProvider } from "./ibex-provider"
import { LivePilotEnv, LivePilotRuntime, resolveLivePilot } from "./live-config"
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

export function resolveUsdtSendMode(env: UsdtSendEnv): {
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
    if (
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

// The process's IBEX environment, read once from the loaded config. It is the
// pilot's runtime identity: only "sandbox" (TEST) can resolve a pilot.
const PILOT_RUNTIME: LivePilotRuntime = Object.freeze({
  ibexEnvironment: IbexConfig?.environment,
})

/**
 * The recipient check before COMPLETED, on the POS observer's configured RPC.
 * Only a pilot that can move money gets one; unset, nothing completes.
 */
const liveChain = (policy: LivePilotPolicy) => {
  if (!livePilotMovesMoney(policy)) return undefined
  const rpc = flashEthereumRpc(process.env)
  return rpc ? ethereumRecipientVerifier(rpc) : undefined
}

const buildPilot = (env: LivePilotEnv, runtime: LivePilotRuntime) => {
  const policy = resolveLivePilot(env, runtime)
  if (!policy) return null
  return usdtLiveSendService({
    ...livePortsOnce(),
    chain: liveChain(policy),
    policy,
    usdtWalletOf,
    limit,
    authorize: authorizeLiveSend,
    report: (event, data) => report(`live_pilot.${event}`, data),
  })
}

// Resolved once per process from its own environment. Startup is read-only
// unless every code gate and the executive approval are open.
let startupPilot: { service: UsdtLiveSendService | null } | undefined
function processPilot(): UsdtLiveSendService | null {
  if (startupPilot) return startupPilot.service
  const policy = resolveLivePilot(process.env, PILOT_RUNTIME)
  startupPilot = { service: buildPilot(process.env, PILOT_RUNTIME) }
  if (policy)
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

/**
 * The live pilot's worker (src/servers/usdt-send-live-worker.ts), or why it
 * stays idle. Only a pilot that can move money gets one: off, quote-only, a
 * funded stage whose code gates or executive approval are closed, and any
 * non-sandbox IBEX environment make no background provider call.
 */
export function usdtSendLiveWorkerFor(
  env: LivePilotEnv = process.env,
  runtime: LivePilotRuntime = PILOT_RUNTIME,
):
  | { ok: true; worker: UsdtSendLiveWorker }
  | { ok: false; reason: "off" | "quote_only" | "funded_locked" } {
  const policy = resolveLivePilot(env, runtime)
  if (!policy) return { ok: false, reason: "off" }
  if (policy.stage === "quote-only") return { ok: false, reason: "quote_only" }
  if (!livePilotMovesMoney(policy)) return { ok: false, reason: "funded_locked" }
  const workerReport = (event: string, data: Record<string, unknown>) =>
    report(`live_pilot.${event}`, data)
  const service = usdtLiveSendService({
    ...livePortsOnce(),
    chain: liveChain(policy),
    policy,
    usdtWalletOf,
    limit,
    authorize: authorizeLiveSend,
    report: workerReport,
  })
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
  if ((env.USDT_SEND_MODE ?? "").trim().toLowerCase() === "test-pilot") {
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
  const { mode, simulationAccounts } = resolveUsdtSendMode(env)
  const provider =
    mode === "simulated" && simulationAccounts.has(accountId)
      ? simulated
      : mode === "live"
        ? live
        : disabledProvider
  return usdtSendService({ store, provider, usdtWalletOf, limit, report })
}
