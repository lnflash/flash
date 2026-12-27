import { baseLogger } from "@services/logger"

import BridgeApiClient, { type Customer } from "./client"

// Starting again makes Bridge touch the customer within seconds (11 s in
// production). Nobody can photograph an ID, take the selfie and be judged inside
// a minute, so nothing in it is a result.
export const RETRY_START_MS = 60 * 1000

export const hasNewsSince = (customer: Customer, seenAt: Date): boolean =>
  Date.parse(customer.updated_at) > seenAt.getTime()

/**
 * True when Bridge changed the customer after the previous start: that try was
 * sent, and the customer has not been told its result. Read this before asking
 * Bridge for a link, which itself touches the customer.
 */
export const previousTryHasNews = async (
  customerId: BridgeCustomerId,
  retry: BridgeKycRetry,
): Promise<boolean> => {
  try {
    return hasNewsSince(await BridgeApiClient.getCustomer(customerId), retry.seenAt)
  } catch (error) {
    // Not worth refusing the new start for. Unknown counts as news: the hourly
    // job reads the customer again before it tells them anything.
    baseLogger.warn({ error, customerId }, "Could not read the previous Bridge check")
    return true
  }
}
