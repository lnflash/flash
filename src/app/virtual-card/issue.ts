import { GridNotReadyError } from "@services/grid/errors"
import { findLiveCardByAccountId } from "@services/mongoose/grid-cards"

import { checkEnabled, dollarAccountIdOf, loadCardholder, withCardLock } from "./common"
import { VirtualCardState, buildVirtualCardState } from "./get-state"
import { createOrAdoptCard, reservedAtOf } from "./issue-card"
import { reserveIssue } from "./reserve-issue"

// PLAN section 2 step 4. The reservation guarantees one card per account; the lock only
// spares a double tap the work. A timeout or 5xx leaves the PENDING row, and the next tap
// reuses its key, so the provider returns the same card.
export const issueVirtualCard = async (
  account: Account,
  now: Date = new Date(),
): Promise<VirtualCardState | Error> => {
  const enabled = checkEnabled()
  if (enabled instanceof Error) return enabled

  const issued = await withCardLock(account.id, async () => {
    const cardholder = await loadCardholder(account.id)
    if (cardholder instanceof Error) return cardholder
    if (cardholder === undefined || cardholder.kycStatus !== "APPROVED") {
      return new GridNotReadyError("Not ready to issue")
    }
    // Before the reservation, so a dollar account the provider has not added yet leaves
    // nothing behind.
    const fundingSource = await dollarAccountIdOf(cardholder)
    if (fundingSource instanceof Error) return fundingSource

    const reservation = await reserveIssue(account.id)
    if (reservation instanceof Error) return reservation

    // A reused reservation may be old: its age decides whether the provider is asked
    // for the customer's cards before the key is posted again.
    let reservedAt: Date | undefined = now
    if (reservation.reused) {
      const row = await findLiveCardByAccountId(account.id)
      if (row instanceof Error) return row
      reservedAt = row === undefined ? undefined : reservedAtOf(row)
    }
    return createOrAdoptCard({
      accountId: account.id,
      cardholder,
      issueKey: reservation.issueKey,
      reservedAt,
      now,
      fundingSource,
    })
  })
  if (issued instanceof Error) return issued

  // The card as created is the state: a card ACTIVE in the create response is ACTIVE at once,
  // with no further card read.
  return buildVirtualCardState(account, { knownCard: issued })
}
