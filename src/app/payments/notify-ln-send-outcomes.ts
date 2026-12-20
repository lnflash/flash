import { getI18nInstance } from "@config"

import { PaymentSendStatus } from "@domain/bitcoin/lightning"
import { getLanguageOrDefault } from "@domain/locale"
import {
  DeviceTokensNotRegisteredNotificationsServiceError,
  FlashNotificationCategories,
} from "@domain/notifications"

import { removeDeviceTokens } from "@app/users/remove-device-tokens"

import { baseLogger } from "@services/logger"
import {
  AccountsRepository,
  UsersRepository,
  WalletsRepository,
} from "@services/mongoose"
import {
  claimLnSendOutcomeNotice,
  dropLnSendOutcomeNotice,
  listLnSendsAwaitingOutcome,
} from "@services/mongoose/internal-transfer-invoices"
import { PushNotificationsService } from "@services/notifications/push-notifications"

import { getLnSendStatusByHash } from "./ln-send-status"

const logger = baseLogger.child({ module: "ln-send-outcomes" })
const i18n = getI18nInstance()

// A send is first looked at a minute after it was made (most settle well
// inside that, and the app is usually still open on the result), and given up
// on after a day: IBEX resolves Lightning payments long before then, and a
// push about a day-old payment would confuse more than it helps.
export const LN_SEND_OUTCOME_MIN_AGE_MS = 60 * 1000
export const LN_SEND_OUTCOME_MAX_AGE_MS = 24 * 60 * 60 * 1000
const BATCH_SIZE = 50
export const LN_SEND_OUTCOME_LOOP_INTERVAL_MS = 60 * 1000

type Outcome = "succeeded" | "failed"

const sendOutcomePush = async ({
  walletId,
  paymentHash,
  outcome,
}: {
  walletId: WalletId
  paymentHash: string
  outcome: Outcome
}): Promise<void> => {
  const wallet = await WalletsRepository().findById(walletId)
  if (wallet instanceof Error) throw wallet
  const account = await AccountsRepository().findById(wallet.accountId)
  if (account instanceof Error) throw account
  const user = await UsersRepository().findById(account.kratosUserId)
  if (user instanceof Error) throw user
  if (!user.deviceTokens || user.deviceTokens.length === 0) return

  const locale = getLanguageOrDefault(user.language)
  const phraseBase = `notification.lnSend.${outcome}`
  const result = await PushNotificationsService().sendFilteredNotification({
    deviceTokens: user.deviceTokens,
    title: i18n.__({ phrase: `${phraseBase}.title`, locale }),
    body: i18n.__({ phrase: `${phraseBase}.body`, locale }),
    notificationCategory: FlashNotificationCategories.Payments,
    notificationSettings: account.notificationSettings,
    data: {
      type: `ln_send_${outcome}`,
      walletId,
      currency: wallet.currency,
      paymentHash,
    },
  })
  if (result instanceof DeviceTokensNotRegisteredNotificationsServiceError) {
    await removeDeviceTokens({ userId: user.id, deviceTokens: result.tokens })
    return
  }
  if (result instanceof Error) throw result
}

/**
 * One pass over Lightning sends whose answer to the user was "pending": read
 * each one's outcome back from IBEX (the same read the app's status poll
 * uses) and, once it is settled or failed, tell the sender. The push is
 * claimed atomically before it is sent, so two replicas never both send it;
 * a send that fails after the claim is not retried (one missed push beats a
 * duplicate about money).
 */
export const notifyLnSendOutcomes = async ({
  now = new Date(),
}: { now?: Date } = {}): Promise<{ sent: number; waiting: number; errors: number }> => {
  const tally = { sent: 0, waiting: 0, errors: 0 }

  const sends = await listLnSendsAwaitingOutcome({
    createdAfter: new Date(now.getTime() - LN_SEND_OUTCOME_MAX_AGE_MS),
    createdBefore: new Date(now.getTime() - LN_SEND_OUTCOME_MIN_AGE_MS),
    limit: BATCH_SIZE,
  })
  if (sends instanceof Error) {
    logger.error({ err: sends }, "could not list sends awaiting an outcome")
    tally.errors += 1
    return tally
  }

  for (const key of sends) {
    const walletId = key.senderWalletId as WalletId
    try {
      const status = await getLnSendStatusByHash({
        walletId,
        paymentHash: key.paymentHash,
        now,
      })
      if (status instanceof Error) {
        // IBEX unreachable or a read error: try again next pass.
        tally.errors += 1
        continue
      }
      if (status === null) {
        // Nothing this read can vouch for (an attempt IBEX never answered,
        // too many attempts). It stays waiting until it ages out.
        tally.waiting += 1
        continue
      }
      if (status === PaymentSendStatus.Pending) {
        tally.waiting += 1
        continue
      }

      const claimed = await claimLnSendOutcomeNotice(key, now)
      if (claimed instanceof Error) {
        tally.errors += 1
        continue
      }
      if (!claimed) continue

      await sendOutcomePush({
        walletId,
        paymentHash: key.paymentHash,
        outcome: status === PaymentSendStatus.Success ? "succeeded" : "failed",
      })
      tally.sent += 1
    } catch (err) {
      tally.errors += 1
      logger.warn({ err, walletId }, "ln send outcome push failed")
    }
  }

  return tally
}

/** Drops the flag on sends that aged out, so the scan stays small. */
export const dropAgedLnSendOutcomes = async ({
  now = new Date(),
}: { now?: Date } = {}): Promise<void> => {
  const aged = await listLnSendsAwaitingOutcome({
    createdAfter: new Date(0),
    createdBefore: new Date(now.getTime() - LN_SEND_OUTCOME_MAX_AGE_MS),
    limit: BATCH_SIZE,
  })
  if (aged instanceof Error) return
  for (const key of aged) await dropLnSendOutcomeNotice(key)
}

export type LnSendOutcomeLoop = { stop: () => Promise<void> }

/** Runs notifyLnSendOutcomes every minute in the ibex-webhook workload. */
export const startLnSendOutcomeLoop = (
  intervalMs = LN_SEND_OUTCOME_LOOP_INTERVAL_MS,
): LnSendOutcomeLoop => {
  let inFlight: Promise<void> | null = null
  let stopping = false

  const fire = () => {
    if (stopping || inFlight) return
    inFlight = (async () => {
      const tally = await notifyLnSendOutcomes()
      if (tally.sent > 0 || tally.errors > 0) {
        logger.info({ tally }, "ln send outcome pass finished")
      }
      await dropAgedLnSendOutcomes()
    })()
      .catch((err) => logger.error({ err }, "ln send outcome loop tick errored"))
      .finally(() => {
        inFlight = null
      })
  }

  const timer = setInterval(fire, intervalMs)
  timer.unref()
  logger.info({ intervalMs }, "ln send outcome loop started")

  return {
    stop: async () => {
      stopping = true
      clearInterval(timer)
      if (inFlight) await inFlight
    },
  }
}
