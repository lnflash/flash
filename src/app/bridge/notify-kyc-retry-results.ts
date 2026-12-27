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
 */

import { AccountsRepository } from "@services/mongoose/accounts"
import BridgeApiClient, { type Customer } from "@services/bridge/client"
import { baseLogger } from "@services/logger"

import { sendBridgeKycNotificationBestEffort } from "./send-kyc-notification"

const logger = baseLogger.child({ module: "bridge-kyc-retry-results" })

const MINUTE_MS = 60 * 1000

// Starting again makes Bridge touch the customer within seconds (11 s in
// production), before the user has sent anything.
export const RETRY_START_MS = 2 * MINUTE_MS
// The events of one try came at most 40 seconds apart, over one minute.
export const RETRY_SETTLED_MS = 5 * MINUTE_MS
// The user opened the check and never finished it.
export const RETRY_ABANDONED_MS = 7 * 24 * 60 * MINUTE_MS

export type KycRetrySummary = {
  waiting: number
  notified: number
  failures: number
}

type RetryState = "in-progress" | "rejected-again" | "over"

const retryState = (customer: Customer, retriedAt: Date, now: number): RetryState => {
  if (customer.status !== "rejected") return "over"

  const updatedAt = Date.parse(customer.updated_at)
  if (updatedAt > retriedAt.getTime() + RETRY_START_MS) {
    return now - updatedAt >= RETRY_SETTLED_MS ? "rejected-again" : "in-progress"
  }
  return now - retriedAt.getTime() >= RETRY_ABANDONED_MS ? "over" : "in-progress"
}

export const notifyBridgeKycRetryResults = async (): Promise<
  KycRetrySummary | RepositoryError
> => {
  const accounts = AccountsRepository()
  const retries = await accounts.listBridgeKycRetries()
  if (retries instanceof Error) return retries

  const summary: KycRetrySummary = { waiting: 0, notified: 0, failures: 0 }

  for (const retry of retries) {
    const { accountId, bridgeCustomerId, retriedAt } = retry
    try {
      const customer = bridgeCustomerId
        ? await BridgeApiClient.getCustomer(bridgeCustomerId)
        : undefined

      const state = customer ? retryState(customer, retriedAt, Date.now()) : "over"
      if (state === "in-progress") {
        summary.waiting++
        continue
      }

      const settled = await accounts.settleBridgeKycRetry(retry)
      if (settled instanceof Error) throw settled
      if (!settled || !customer || state === "over") continue

      await sendBridgeKycNotificationBestEffort({
        accountId,
        outcome: "rejected",
        kycStatus: "rejected",
        rejectionReasons: customer.rejection_reasons,
      })
      summary.notified++
    } catch (error) {
      logger.error({ error, accountId }, "Could not settle a repeated Bridge check")
      summary.failures++
    }
  }

  return summary
}
