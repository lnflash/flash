/**
 * Tells a customer Bridge rejected the result of a repeated check.
 *
 * Bridge leaves such a customer on "rejected" while it looks at the new try, and
 * sends about ten events along the way, all with that same status. No single
 * event says "this is the new result", so the webhook, which acts on a changed
 * status, stays quiet when the new try is rejected too. The hourly Bridge Job
 * calls this instead: once Bridge has stopped changing the customer, a status
 * that is still "rejected" is the result.
 *
 * Any other result changes the status, and the webhook tells the customer.
 *
 * The wait goes on after a notice, from the change it was about. If Bridge had
 * only saved half a try by then, the real result still gets its own notice.
 */

import { AccountsRepository } from "@services/mongoose/accounts"
import BridgeApiClient, { type Customer } from "@services/bridge/client"
import { hasNewsSince } from "@services/bridge/kyc-retry"
import { baseLogger } from "@services/logger"

import { deliverBridgeKycNotification } from "./send-kyc-notification"

const logger = baseLogger.child({ module: "bridge-kyc-retry-results" })

const MINUTE_MS = 60 * 1000

// The events of one try came at most 40 seconds apart, over one minute. The rest
// is for a user who stops halfway, say to find their passport.
export const RETRY_SETTLED_MS = 30 * MINUTE_MS
export const RETRY_ABANDONED_MS = 7 * 24 * 60 * MINUTE_MS

export type KycRetrySummary = {
  waiting: number
  notified: number
  failures: number
}

type RetryState = "in-progress" | "rejected-again" | "over"

const retryState = (
  customer: Customer,
  { startedAt, seenAt }: BridgeKycRetry,
  now: number,
): RetryState => {
  if (customer.status !== "rejected") return "over"
  if (hasNewsSince(customer, seenAt)) {
    const quietFor = now - Date.parse(customer.updated_at)
    return quietFor >= RETRY_SETTLED_MS ? "rejected-again" : "in-progress"
  }
  return now - startedAt.getTime() >= RETRY_ABANDONED_MS ? "over" : "in-progress"
}

// Claims the news before sending, so that nobody is told twice, and gives it
// back when the notice could not be sent. False when someone else got there.
const announce = async (
  accountId: AccountId,
  { seenAt }: BridgeKycRetry,
  customer: Customer,
): Promise<boolean | Error> => {
  const accounts = AccountsRepository()
  const newsAt = new Date(customer.updated_at)

  const claimed = await accounts.advanceBridgeKycRetry(accountId, seenAt, newsAt)
  if (claimed !== true) return claimed

  const sent = await deliverBridgeKycNotification({
    accountId,
    outcome: "rejected",
    kycStatus: "rejected",
    rejectionReasons: customer.rejection_reasons,
  }).catch((error: unknown) =>
    error instanceof Error ? error : new Error(String(error)),
  )
  if (sent === true) return true

  const givenBack = await accounts.advanceBridgeKycRetry(accountId, newsAt, seenAt)
  return givenBack instanceof Error ? givenBack : sent
}

export const notifyBridgeKycRetryResults = async (): Promise<
  KycRetrySummary | RepositoryError
> => {
  const accounts = AccountsRepository()
  const retries = await accounts.listBridgeKycRetries()
  if (retries instanceof Error) return retries

  const summary: KycRetrySummary = { waiting: 0, notified: 0, failures: 0 }

  for (const { accountId, bridgeCustomerId, retry } of retries) {
    try {
      const customer = bridgeCustomerId
        ? await BridgeApiClient.getCustomer(bridgeCustomerId)
        : undefined
      const state = customer ? retryState(customer, retry, Date.now()) : "over"

      if (state === "in-progress") {
        summary.waiting++
      } else if (state === "over" || !customer) {
        const ended = await accounts.endBridgeKycRetry(accountId, retry.seenAt)
        if (ended instanceof Error) throw ended
      } else {
        const announced = await announce(accountId, retry, customer)
        if (announced instanceof Error) throw announced
        if (announced) summary.notified++
      }
    } catch (error) {
      logger.error({ error, accountId }, "Could not settle a repeated Bridge check")
      summary.failures++
    }
  }

  return summary
}
