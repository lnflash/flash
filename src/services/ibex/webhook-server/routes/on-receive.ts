import express, { Request, Response, NextFunction } from "express"
import rateLimitMiddleware from "express-rate-limit"
import { notifyOpsEvent } from "@services/alerts/ops-events"
import { baseLogger, baseLogger as logger } from "@services/logger"
import { NotificationsService } from "@services/notifications"

import {
  AccountsRepository,
  UsersRepository,
  WalletsRepository,
} from "@services/mongoose"
import { CallbackEventType } from "@domain/callback"
import { RepositoryError } from "@domain/errors"
import { WalletCurrency } from "@domain/shared"
import {
  DeviceTokensNotRegisteredNotificationsServiceError,
  NotificationsServiceError,
} from "@domain/notifications"
import { notifyReceive } from "@app/callback/notify-receive"
import { getCurrentPriceAsDisplayPriceRatio } from "@app/prices"
import { getI18nInstance } from "@config"
import { getLanguageOrDefault } from "@domain/locale"
import { removeDeviceTokens } from "@app/users/remove-device-tokens"
import { buildLegs } from "@app/payment-splits/build-legs"
import { executePendingSplits } from "@app/payment-splits/execute-pending-splits"
import { resolveShadow } from "@app/payment-splits/receive-account"
import type { SplitReceiveAccountRecord } from "@services/mongoose/split-receive-accounts"
import { isInternalTransferInvoice } from "@services/mongoose/internal-transfer-invoices"
import { PaymentSplitRulesRepository } from "@services/mongoose/payment-split-rules"
import { ZapRequestModel } from "@services/mongoose/zap-request"
import {
  IBEX_ONCHAIN_OPEN_STATUSES,
  IbexOnChainPendingReceivesRepository,
  OnChainPushKind,
  PENDING_RECEIVE_WALLET_CURRENCIES,
  withTimeout,
} from "@services/mongoose/ibex-onchain-pending-receives"
import { ZapPublisher } from "@services/nostr/zapPublisher"
import { ibexWebhookPaths } from "@services/ibex/webhook-config"
import {
  onChainLiveStage,
  onChainLiveStatusData,
} from "@domain/notifications/onchain-live-status"

import { authenticate, logRequest, validateIbexIp } from "../middleware"

const USDT_MICROS_PER_MAJOR_UNIT = 1_000_000

interface PaymentContext {
  receiverWallet: Wallet
  recipientAccount: Account
  recipientUser: User
  // Set when the receive landed on a shadow receive account (ENG-717): the
  // settle middleware branches on it, and the notification replaces the plain
  // receive push with the split push.
  splitReceive?: { shadowId: string; walletId: string }
}

interface PaymentRequest extends Request {
  paymentContext?: PaymentContext
}

const fetchPaymentContext = async (
  req: PaymentRequest,
  resp: Response,
  next: NextFunction,
) => {
  const { transaction } = req.body
  const recipientWalletId = transaction.accountId

  // A receive on a shadow receive account resolves to the OWNING wallet's
  // account/user: the merchant must be notified, and the settle middleware
  // needs the shadow → wallet mapping. Looked up BEFORE WalletsRepository —
  // a shadow id is never a wallet id.
  //
  // Fail-OPEN on a resolve error (a Mongo blip): treat the receive as a plain
  // wallet receive. A 500 here makes IBEX redeliver and re-run notifications;
  // the reconcile rebuilds any missed shadow legs instead, so failing open
  // loses nothing but time.
  let shadow: SplitReceiveAccountRecord | null = null
  try {
    const resolved = await resolveShadow(recipientWalletId)
    if (resolved instanceof Error) {
      logger.error(
        resolved,
        `Failed to resolve split receive account with id ${recipientWalletId}; treating as a plain receive — the split reconcile will cover it`,
      )
    } else {
      shadow = resolved
    }
  } catch (err) {
    logger.error(
      { err, accountId: recipientWalletId },
      "split receive resolution threw; treating as a plain receive",
    )
  }

  const receiverWallet = await WalletsRepository().findById(
    (shadow?.walletId ?? recipientWalletId) as WalletId,
  )
  if (receiverWallet instanceof RepositoryError) {
    logger.error(receiverWallet, `Failed to fetch wallet with id ${recipientWalletId}`)
    return resp.sendStatus(500)
  }

  const recipientAccount = await AccountsRepository().findById(receiverWallet.accountId)
  if (recipientAccount instanceof Error) {
    logger.error(
      recipientAccount,
      `Failed to fetch account with id ${receiverWallet.accountId}`,
    )
    return resp.sendStatus(500)
  }

  const recipientUser = await UsersRepository().findById(recipientAccount.kratosUserId)
  if (recipientUser instanceof Error) {
    logger.error(
      recipientUser,
      `Failed to fetch user with kratos id ${recipientAccount.kratosUserId}`,
    )
    return resp.sendStatus(500)
  }
  req.paymentContext = {
    receiverWallet,
    recipientAccount,
    recipientUser,
    ...(shadow
      ? { splitReceive: { shadowId: recipientWalletId, walletId: receiverWallet.id } }
      : {}),
  }
  next()
}

// The receive time from the webhook body, so a rule created after the receive
// (a replay that lands after the merchant set or re-saved a split) never fires
// on it. Undefined when IBEX sent no parseable time.
const parseReceivedAt = (transaction: unknown): Date | undefined => {
  const tx = transaction as { settledAt?: unknown; createdAt?: unknown } | undefined
  for (const value of [tx?.settledAt, tx?.createdAt]) {
    if (typeof value !== "string" && typeof value !== "number") continue
    const date = new Date(value)
    if (!Number.isNaN(date.getTime())) return date
  }
  return undefined
}

// ENG-717: build (never send from this middleware — execution runs after
// next()) the payout legs for a receive settled on a shadow receive account.
// Failure here must not fail the webhook: IBEX would retry it and re-run the
// receive notification. The split reconcile re-reads shadow receives and
// builds any leg set this step missed: every paymentSplits.reconcileIntervalMs
// from this pod's split loop (lookback = interval plus margin) and once a day
// from the galoy cron (lookback = a day plus margin). Duplicate deliveries
// are duplicate-key no-ops.
//
// Execution runs fire-and-forget AFTER next() (see routes below): the webhook
// must return 200 fast, and a failed execution is the loop's retry problem.
const settleSplitReceive = async (
  req: PaymentRequest,
  _resp: Response,
  next: NextFunction,
) => {
  if (!req.paymentContext) return next()

  try {
    const { transaction } = req.body
    const paymentHash = parsePaymentHash(transaction?.invoice?.hash)
    const amount = Number(transaction?.amount)
    const { splitReceive, receiverWallet } = req.paymentContext
    if (splitReceive && paymentHash && Number.isFinite(amount)) {
      const built = await buildLegs({
        walletId: splitReceive.walletId,
        sourceIbexAccountId: splitReceive.shadowId,
        triggerKey: paymentHash,
        paymentHash,
        grossAmount: amount,
        currency: receiverWallet.currency,
        receivedAt: parseReceivedAt(transaction),
      })
      if (built instanceof Error) {
        logger.error(
          { err: built, walletId: splitReceive.walletId, paymentHash },
          "Failed to build split legs; the split reconcile will pick it up",
        )
      }
    }
  } catch (err) {
    logger.error(
      { err },
      "Failed to build split legs; the split reconcile will pick it up",
    )
  }

  next()
}

// Fire-and-forget executor kick after the response is on its way. Errors are
// logged, never thrown: the split loop retries everything still `pending`.
const executeSplitLegs = () => {
  executePendingSplits().catch((err) =>
    logger.error({ err }, "inline split execution failed; the split loop will retry"),
  )
}

// The receiver's own webhook (callbackEndpointAdd), for accounts that integrate
// with us. Fire-and-forget after the response, like the split executor: a slow
// callback provider must not hold up our answer to IBEX.
const sendReceiveCallback = async (req: PaymentRequest): Promise<void> => {
  if (!req.paymentContext) return
  const { recipientAccount, splitReceive } = req.paymentContext
  const { transaction } = req.body
  const paymentHash = parsePaymentHash(transaction?.invoice?.hash)
  if (!paymentHash) return

  const internal = await isInternalTransferInvoice(paymentHash)
  if (internal instanceof Error) {
    logger.warn(
      { err: internal, paymentHash },
      "receive callback: could not tell a Flash transfer from a Lightning one; reported as Lightning",
    )
  }

  await notifyReceive({
    account: recipientAccount,
    eventType:
      internal === true
        ? CallbackEventType.ReceiveIntraledger
        : CallbackEventType.ReceiveLightning,
    // A split receive settles on the shadow account, whose transaction ids the
    // owner cannot look up.
    txid: splitReceive ? undefined : asString(transaction.id),
    paymentHash,
  })
}

const sendLightningNotification = async (
  req: PaymentRequest,
  resp: Response,
  next: NextFunction,
) => {
  if (!req.paymentContext) return next()

  const { transaction, receivedMsat } = req.body
  const receivedSat = receivedMsat / 1000
  const { receiverWallet, recipientAccount, recipientUser, splitReceive } =
    req.paymentContext

  // A receive on a shadow replaces the plain receive push with the split push:
  // the merchant's wallet is credited the NET moments later, so "received $50"
  // would be wrong. "Received $50 · $5 split to @partner" names both legs.
  if (splitReceive) {
    await sendSplitReceivedNotification(req)
    notifyOpsEvent({
      flow: "deposit",
      phase: "succeeded",
      status: "success",
      accountId: recipientAccount.id,
      amount: { value: transaction.amount, currency: receiverWallet.currency },
      meta: { type: "lightning", splitReceive: "true" },
    })
    return next()
  }

  const nsResp = await NotificationsService().lightningTxReceived({
    recipientAccountId: recipientAccount.id,
    recipientWalletId: receiverWallet.id,
    paymentAmount: toPaymentAmount(receiverWallet.currency)(transaction.amount),
    displayPaymentAmount: await toDisplayAmount(recipientAccount.displayCurrency)(
      receivedSat,
    ),
    paymentHash: transaction.invoice.hash,
    recipientDeviceTokens: recipientUser.deviceTokens,
    recipientNotificationSettings: recipientAccount.notificationSettings,
    recipientLanguage: recipientUser.language,
  })

  if (nsResp instanceof DeviceTokensNotRegisteredNotificationsServiceError) {
    await removeDeviceTokens({ userId: recipientUser.id, deviceTokens: nsResp.tokens })
  } else if (nsResp instanceof NotificationsServiceError) {
    logger.error(nsResp)
  }

  notifyOpsEvent({
    flow: "deposit",
    phase: "succeeded",
    status: "success",
    accountId: recipientAccount.id,
    amount: { value: transaction.amount, currency: receiverWallet.currency },
    meta: { type: "lightning" },
  })

  next()
}

// The split variant of the receive push (ENG-717): names the gross and where
// the shares went. Best-effort like every notification on a money path — the
// legs were already built and will pay regardless.
const i18n = getI18nInstance()

const sendSplitReceivedNotification = async (req: PaymentRequest): Promise<void> => {
  try {
    const { transaction } = req.body
    const { recipientUser, receiverWallet, splitReceive } = req.paymentContext!
    if (!splitReceive) return

    const rules = await PaymentSplitRulesRepository().listByWalletId(receiverWallet.id, {
      enabledOnly: true,
    })
    const destinations: string[] = []
    if (rules instanceof Error) {
      // The push still goes out without destination names: the merchant must
      // hear about the receive even when the split metadata is unreadable.
      logger.warn(rules, "could not list split rules for the receive push")
    } else {
      for (const rule of rules) {
        const wallet = await WalletsRepository().findById(
          rule.destinationWalletId as WalletId,
        )
        let name: string | undefined
        if (!(wallet instanceof Error)) {
          const account = await AccountsRepository().findById(wallet.accountId)
          if (!(account instanceof Error) && account.username)
            name = `@${account.username}`
        }
        destinations.push(name ?? rule.destinationWalletId)
      }
    }

    const locale = getLanguageOrDefault(recipientUser.language)
    const title = i18n.__({
      phrase: "notification.paymentSplit.received.title",
      locale,
    })
    const body = i18n.__(
      { phrase: "notification.paymentSplit.received.body", locale },
      { amount: Number(transaction.amount).toFixed(2), splits: destinations.join(", ") },
    )

    if (recipientUser.deviceTokens && recipientUser.deviceTokens.length > 0) {
      const nsResp = await NotificationsService().adminPushNotificationSend({
        deviceTokens: recipientUser.deviceTokens,
        title,
        body,
        data: { type: "payment_split_received" },
      })
      if (nsResp instanceof NotificationsServiceError) {
        logger.error(nsResp, "split receive push failed")
      }
    }
  } catch (err) {
    logger.error({ err }, "split receive push failed")
  }
}

// --- On-chain receives (ENG-925) ---
// IBEX calls the on-chain webhook once per status change (INITIATED, MEMPOOL,
// BLOCKCHAIN, then CONFIRMED or FAILED) and retries deliveries. Each call
// updates one tracked receive, so the history can show it as PENDING before
// IBEX lists it, and claims at most one "incoming" push (first open status)
// and one "received" push (CONFIRMED). Every failure here is logged and the
// webhook still answers 200: a store error must never make IBEX stop or
// repeat a real settlement, and a slow store never holds the 200 longer than
// PENDING_RECEIVES_TIMEOUT_MS. Only USD and USDT wallets are tracked (their
// settled rows are what the history lists); any other wallet, or a body
// without an IBEX transactionId, gets the untracked pre-ENG-925 push.

type OnchainStatusKind = "open" | "confirmed" | "failed" | "unknown"

const onchainStatusOf = (
  status: unknown,
): { status: string; kind: OnchainStatusKind } => {
  // IBEX documents `status` on every call. A body without one is read as the
  // pre-status behavior: a settled receive.
  if (status === undefined || status === null || status === "")
    return { status: "CONFIRMED", kind: "confirmed" }
  const normalized = String(status).toUpperCase()
  if ((IBEX_ONCHAIN_OPEN_STATUSES as readonly string[]).includes(normalized))
    return { status: normalized, kind: "open" }
  if (normalized === "CONFIRMED") return { status: normalized, kind: "confirmed" }
  if (normalized === "FAILED") return { status: normalized, kind: "failed" }
  return { status: normalized, kind: "unknown" }
}

const asString = (value: unknown): string | undefined =>
  typeof value === "string" && value ? value : undefined

const asNumber = (value: unknown): number | undefined => {
  const n =
    typeof value === "number"
      ? value
      : typeof value === "string" && value.trim() !== ""
        ? Number(value)
        : NaN
  return Number.isFinite(n) ? n : undefined
}

type OnchainReceive = {
  ibexTransactionId: string | undefined
  status: string
  kind: OnchainStatusKind
  amount: number | undefined
  amountSat: number | undefined
  txid: string | undefined
}

// Records the delivery and returns the push this call may send, if any.
// undefined = nothing to send (already sent, failed, or a stale open status
// after the receive was final).
const trackOnchainReceive = async (
  req: PaymentRequest,
  receive: OnchainReceive & { ibexTransactionId: string },
): Promise<OnChainPushKind | undefined | Error> => {
  const { body } = req
  const transaction = body?.transaction ?? {}
  const { receiverWallet } = req.paymentContext!
  const repo = IbexOnChainPendingReceivesRepository()

  const upserted = await repo.upsert({
    ibexTransactionId: receive.ibexTransactionId,
    ibexLedgerTransactionId: asString(transaction.id),
    walletId: receiverWallet.id,
    walletCurrency: receiverWallet.currency,
    amount: receive.amount,
    currencyId: asNumber(transaction.currencyId),
    transactionTypeId: asNumber(transaction.transactionTypeId),
    amountSat: receive.amountSat,
    feeSat: asNumber(body?.feeSat),
    txid: receive.txid,
    address: asString(body?.destinationAddress),
    confirmations: asNumber(body?.blockConfirmations),
    status: receive.status,
    final: receive.kind !== "open",
  })
  if (upserted instanceof Error) return upserted
  if ("notApplied" in upserted) return undefined
  if (receive.kind === "failed") return undefined

  const pushKind: OnChainPushKind = receive.kind === "open" ? "pending" : "received"
  const claimed = await repo.claimPush({
    ibexTransactionId: receive.ibexTransactionId,
    kind: pushKind,
  })
  if (claimed instanceof Error) return claimed
  return claimed ? pushKind : undefined
}

// The amount in the credited wallet's own currency, as the Lightning push
// builds it: USD in cents, USDT in micros (labelled by the push content), BTC
// in sats.
const onchainPaymentAmount = (
  currency: WalletCurrency,
  amount: number | undefined,
  amountSat: number | undefined,
): PaymentAmount<WalletCurrency> | undefined => {
  if (currency === WalletCurrency.Btc) {
    if (amountSat === undefined) return undefined
    return {
      amount: BigInt(Math.round(amountSat)),
      currency,
    } as PaymentAmount<WalletCurrency>
  }
  if (amount === undefined) return undefined
  const paymentAmount = toPaymentAmount(currency)(amount)
  return paymentAmount.amount === undefined ? undefined : paymentAmount
}

const sendOnchainPush = async (
  req: PaymentRequest,
  kind: OnChainPushKind,
  receive: OnchainReceive,
): Promise<void> => {
  const { receiverWallet, recipientAccount, recipientUser } = req.paymentContext!

  const paymentAmount = onchainPaymentAmount(
    receiverWallet.currency,
    receive.amount,
    receive.amountSat,
  )
  if (!paymentAmount) {
    logger.error(
      { ibexTransactionId: receive.ibexTransactionId, status: receive.status },
      "Invalid on-chain receive amount; push skipped",
    )
    return
  }

  const args = {
    recipientAccountId: recipientAccount.id,
    recipientWalletId: receiverWallet.id,
    paymentAmount,
    displayPaymentAmount:
      receive.amountSat === undefined
        ? undefined
        : await toDisplayAmount(recipientAccount.displayCurrency)(receive.amountSat),
    recipientDeviceTokens: recipientUser.deviceTokens,
    recipientNotificationSettings: recipientAccount.notificationSettings,
    recipientLanguage: recipientUser.language,
    txHash: (receive.txid ?? "") as OnChainTxHash,
  }
  const notifications = NotificationsService()
  const nResp =
    kind === "pending"
      ? await notifications.onChainTxReceivedPending(args)
      : await notifications.onChainTxReceived(args)

  if (nResp instanceof DeviceTokensNotRegisteredNotificationsServiceError) {
    await removeDeviceTokens({ userId: recipientUser.id, deviceTokens: nResp.tokens })
  } else if (nResp instanceof NotificationsServiceError) {
    logger.error(nResp)
  }

  if (kind === "received") {
    notifyOpsEvent({
      flow: "deposit",
      phase: "succeeded",
      status: "success",
      accountId: recipientAccount.id,
      amount: { value: receive.amount ?? 0, currency: receiverWallet.currency },
      meta: { type: "onchain", txHash: receive.txid ?? "" },
    })
  }
}

// The silent push behind the app's lock screen live status, on every status
// IBEX reports (the visible pushes above stay at most one each). Best-effort:
// it never changes the webhook's answer.
const sendOnchainLiveStatus = async (
  req: PaymentRequest,
  receive: OnchainReceive & { ibexTransactionId: string },
): Promise<void> => {
  try {
    const { receiverWallet, recipientAccount, recipientUser } = req.paymentContext!
    const stage = onChainLiveStage(receive.status)
    if (!stage || !recipientUser.deviceTokens?.length) return
    // FAILED and CONFIRMED are both final: whichever comes first ends it.
    const rank = stage.outcome === 0 ? stage.stage : 3
    const claimed = await withTimeout(
      IbexOnChainPendingReceivesRepository().claimLiveStatus({
        ibexTransactionId: receive.ibexTransactionId,
        rank,
      }),
    )
    if (claimed !== true) return
    const data = onChainLiveStatusData({
      ibexTransactionId: receive.ibexTransactionId,
      status: receive.status,
      walletId: receiverWallet.id,
      currency: receiverWallet.currency,
      amount: receive.amount,
      amountSat: receive.amountSat,
      address: asString(req.body?.destinationAddress),
    })
    if (!data) return
    const nsResp = await NotificationsService().onChainReceiveLiveStatus({
      deviceTokens: recipientUser.deviceTokens,
      notificationSettings: recipientAccount.notificationSettings,
      data,
    })
    if (nsResp instanceof DeviceTokensNotRegisteredNotificationsServiceError) {
      await removeDeviceTokens({ userId: recipientUser.id, deviceTokens: nsResp.tokens })
    } else if (nsResp instanceof NotificationsServiceError) {
      logger.warn({ err: nsResp }, "on-chain live status push failed")
    }
  } catch (err) {
    logger.warn({ err }, "on-chain live status push failed")
  }
}

const handleOnchainReceive = async (
  req: PaymentRequest,
  _res: Response,
  next: NextFunction,
) => {
  if (!req.paymentContext) return next()

  try {
    const body = req.body ?? {}
    const transaction = body.transaction ?? {}
    const { status, kind } = onchainStatusOf(body.status)
    const receive: OnchainReceive = {
      // Keyed on the top-level IBEX transactionId only: falling back to the
      // nested ledger id could give one receive two records.
      ibexTransactionId: asString(body.transactionId),
      status,
      kind,
      amount: asNumber(transaction.amount),
      amountSat: asNumber(body.amountSat),
      txid: asString(body.networkTransactionId) ?? asString(transaction.hash),
    }

    if (kind === "unknown") {
      logger.warn(
        { status, ibexTransactionId: receive.ibexTransactionId },
        "Unknown IBEX on-chain status; ignored",
      )
      return next()
    }

    let tracked: OnChainPushKind | undefined | Error | "untracked" = "untracked"
    let push: OnChainPushKind | undefined =
      kind === "open" ? "pending" : kind === "confirmed" ? "received" : undefined

    const { ibexTransactionId } = receive
    const tracksCurrency = PENDING_RECEIVE_WALLET_CURRENCIES.includes(
      req.paymentContext.receiverWallet.currency,
    )
    if (!ibexTransactionId || !tracksCurrency) {
      // Not tracked, so not deduped: the push goes out as it did before
      // ENG-925.
      if (!ibexTransactionId)
        logger.warn({ status }, "On-chain webhook without an IBEX transaction id")
    } else {
      tracked = await withTimeout(
        trackOnchainReceive(req, { ...receive, ibexTransactionId }),
      )
      if (tracked instanceof Error) {
        // Fail open: a duplicate push beats a silent receive.
        logger.error(
          { err: tracked, ibexTransactionId, status },
          "Failed to track on-chain receive; push sent without dedupe",
        )
      } else {
        push = tracked
      }
    }

    // Each push on its own: a failed visible push never holds back the
    // live status, nor the reverse.
    if (push) {
      await sendOnchainPush(req, push, receive).catch((err) =>
        logger.error({ err }, "On-chain receive push failed"),
      )
    }
    // Only for a tracked receive, whose record dedupes and orders the live
    // status pushes.
    if (ibexTransactionId && tracked !== "untracked" && !(tracked instanceof Error)) {
      await sendOnchainLiveStatus(req, { ...receive, ibexTransactionId })
    }
  } catch (err) {
    logger.error({ err }, "On-chain receive handling failed")
  }

  next()
}

const sendZapReceipt = async (
  req: PaymentRequest,
  _resp: Response,
  next: NextFunction,
) => {
  if (!req.paymentContext) return next()

  const { transaction } = req.body
  const paymentHash = parsePaymentHash(transaction?.invoice?.hash)
  if (!paymentHash) {
    logger.warn("Skipping zap receipt for invalid payment hash")
    return next()
  }

  const zapRequest = await ZapRequestModel.findOne({ invoiceHash: { $eq: paymentHash } })
  if (!zapRequest) return next()

  try {
    await ZapPublisher.publishFromWebhook({
      zapRequest: JSON.parse(zapRequest.nostrJson),
      amountMsat: zapRequest.amountMsat,
      bolt11: zapRequest.bolt11,
    })
    zapRequest.fulfilled = true
    await zapRequest.save()
  } catch (err) {
    logger.error({ err }, "Failed to publish zap receipt")
  }

  next()
}

// --- Routes ---
const paths = ibexWebhookPaths.onReceive

const router = express.Router()

const webhookRateLimit = rateLimitMiddleware({
  windowMs: 60_000,
  limit: 120,
  standardHeaders: true,
  legacyHeaders: false,
})

const respond200 = (_req: Request, resp: Response) => {
  // Split legs built above are executed in-process, after the response —
  // §2.3: settle → 200 → execute. Internal pays are synchronous (~0.5 s) and
  // the loop retries anything left pending.
  if ((_req as PaymentRequest).paymentContext?.splitReceive) executeSplitLegs()
  sendReceiveCallback(_req).catch((err) =>
    logger.error({ err }, "receive callback failed"),
  )
  resp.status(200).end()
}

router.post(
  paths.invoice,
  webhookRateLimit,
  validateIbexIp,
  authenticate,
  logRequest,
  fetchPaymentContext,
  settleSplitReceive,
  sendLightningNotification,
  sendZapReceipt,
  respond200,
)

router.post(
  paths.lnurl,
  webhookRateLimit,
  validateIbexIp,
  authenticate,
  logRequest,
  fetchPaymentContext,
  settleSplitReceive,
  sendLightningNotification,
  sendZapReceipt,
  respond200,
)

router.post(
  paths.zap,
  webhookRateLimit,
  validateIbexIp,
  authenticate,
  logRequest,
  fetchPaymentContext,
  sendZapReceipt,
  (_req, resp) => resp.status(200).end(),
)

router.post(
  paths.cashout,
  webhookRateLimit,
  validateIbexIp,
  authenticate,
  logRequest,
  (_req, resp) => {
    baseLogger.info("Received payment for cashout.")
    resp.status(200).end()
  },
)

router.post(
  paths.onchain,
  webhookRateLimit,
  validateIbexIp,
  authenticate,
  logRequest,
  fetchPaymentContext,
  handleOnchainReceive,
  (_req, resp) => {
    baseLogger.info("Received onchain payment.")
    resp.status(200).end()
  },
)

export { paths, router }

// --- Helper functions ---
const PaymentHashRegex = /^[0-9a-f]{64}$/i

const parsePaymentHash = (hash: unknown) =>
  typeof hash === "string" && PaymentHashRegex.test(hash) ? hash : undefined

const toPaymentAmount = (currency: WalletCurrency) => (dollarAmount: number) => {
  let amount: PaymentAmount<WalletCurrency>["amount"] | undefined
  if (currency === WalletCurrency.Usd) amount = BigInt(Math.round(dollarAmount * 100))
  if (currency === WalletCurrency.Usdt)
    amount = BigInt(Math.round(dollarAmount * USDT_MICROS_PER_MAJOR_UNIT))
  return { amount: amount as PaymentAmount<WalletCurrency>["amount"], currency }
}

const toDisplayAmount = (currency: DisplayCurrency) => async (sats: number) => {
  const displayCurrencyPrice = await getCurrentPriceAsDisplayPriceRatio({ currency })
  if (displayCurrencyPrice instanceof Error) {
    logger.warn(displayCurrencyPrice, "displayCurrencyPrice")
    return undefined
  }
  return displayCurrencyPrice.convertFromWallet({
    amount: BigInt(Math.round(sats)),
    currency: "BTC",
  })
}
