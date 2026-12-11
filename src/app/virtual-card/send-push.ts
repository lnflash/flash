import { sendOutcomeNotificationBestEffort } from "@app/notifications/send-outcome-notification"
import { GridCardTransaction } from "@services/grid/types"

import { displayMerchant } from "./test-merchants"

const formatCentsAsDollars = (cents: number): string => `$${(cents / 100).toFixed(2)}`

/**
 * One push for a purchase result: an approved authorization reads as a purchase, a
 * declined one as a decline. Best effort by construction, so a notification failure never
 * makes the webhook router retry an event it already applied.
 */
export const sendVirtualCardPushBestEffort = async ({
  accountId,
  transaction,
}: {
  accountId: string
  transaction: GridCardTransaction
}): Promise<void> => {
  const declined = transaction.status === "DECLINED"
  const amount = formatCentsAsDollars(transaction.authorizedAmount.amount)
  const merchant = displayMerchant(transaction.merchant.descriptor)

  return sendOutcomeNotificationBestEffort({
    accountId,
    phraseBase: declined
      ? "notification.virtualCard.declined"
      : "notification.virtualCard.purchase",
    dataType: "virtual_card",
    amountArg: amount,
    bodyArgs: { merchant },
    extraData: { merchant },
    logMessage: declined
      ? "Failed to send card declined push notification"
      : "Failed to send card purchase push notification",
    logContext: { accountId },
  })
}
