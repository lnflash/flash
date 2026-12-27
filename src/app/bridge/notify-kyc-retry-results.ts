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

import { AccountStatus } from "@domain/accounts/primitives"
import { AccountsRepository } from "@services/mongoose/accounts"
import BridgeApiClient from "@services/bridge/client"
import { hasNewsSince } from "@services/bridge/kyc-retry"
import { baseLogger } from "@services/logger"

import { deliverBridgeKycNotification } from "./send-kyc-notification"

const logger = baseLogger.child({ module: "bridge-kyc-retry-results" })

const MINUTE_MS = 60 * 1000

// The events of one try came at most 40 seconds apart, over one minute. The rest
// is for a user who stops halfway, say to find their passport.
export const RETRY_SETTLED_MS = 30 * MINUTE_MS
// Also covers a manual review at Bridge, which can take more than a week.
export const RETRY_ABANDONED_MS = 30 * 24 * 60 * MINUTE_MS

export type KycRetrySummary = {
  waiting: number
  notified: number
  failures: number
}

export const notifyBridgeKycRetryResults = async (): Promise<
  KycRetrySummary | RepositoryError
> => {
  const accounts = AccountsRepository()
  const retries = await accounts.listBridgeKycRetries()
  if (retries instanceof Error) return retries

  const summary: KycRetrySummary = { waiting: 0, notified: 0, failures: 0 }

  for (const waiting of retries) {
    const { accountId, bridgeCustomerId, retry } = waiting
    const expired = Date.now() - retry.startedAt.getTime() >= RETRY_ABANDONED_MS
    const end = () => accounts.endBridgeKycRetry(accountId, retry.seenAt)

    try {
      const customer =
        bridgeCustomerId && waiting.status === AccountStatus.Active
          ? await BridgeApiClient.getCustomer(bridgeCustomerId)
          : undefined

      // Nothing left to tell: the webhook announced another status, or the
      // account is no longer in use.
      if (customer?.status !== "rejected") {
        const ended = await end()
        if (ended instanceof Error) throw ended
        continue
      }

      const updatedAt = new Date(customer.updated_at)
      if (!hasNewsSince(customer, retry.seenAt)) {
        if (!expired) {
          summary.waiting++
          continue
        }
        const ended = await end()
        if (ended instanceof Error) throw ended
        continue
      }
      if (Date.now() - updatedAt.getTime() < RETRY_SETTLED_MS) {
        summary.waiting++
        continue
      }

      // Sent first and noted after: a run that dies in between repeats the
      // notice, where the other order would lose it.
      const sent = await deliverBridgeKycNotification({
        accountId,
        outcome: "rejected",
        kycStatus: "rejected",
        rejectionReasons: customer.rejection_reasons,
      })
      if (sent instanceof Error) throw sent
      summary.notified++

      const noted = await accounts.advanceBridgeKycRetry(
        accountId,
        retry.seenAt,
        updatedAt,
      )
      if (noted instanceof Error) throw noted
    } catch (error) {
      logger.error({ error, accountId }, "Could not settle a repeated Bridge check")
      summary.failures++
      if (expired) await end()
    }
  }

  return summary
}
