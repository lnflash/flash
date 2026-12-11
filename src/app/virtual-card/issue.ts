import { gridApi } from "@services/grid"
import { GridNotReadyError } from "@services/grid/errors"
import { attachCardId } from "@services/mongoose/grid-cards"

import { checkEnabled, loadCardholder, virtualCardLogger, withCardLock } from "./common"
import { VirtualCardState, buildVirtualCardState } from "./get-state"
import { reserveIssue } from "./reserve-issue"

// PLAN section 2 step 4. The reservation guarantees one card per account; the lock only
// spares a double tap the work. A timeout or 5xx leaves the PENDING row, and the next tap
// reuses its key, so the provider returns the same card.
export const issueVirtualCard = async (
  account: Account,
): Promise<VirtualCardState | Error> => {
  const enabled = checkEnabled()
  if (enabled instanceof Error) return enabled

  const issued = await withCardLock(account.id, async () => {
    const cardholder = await loadCardholder(account.id)
    if (cardholder instanceof Error) return cardholder
    if (cardholder === undefined || cardholder.kycStatus !== "APPROVED") {
      return new GridNotReadyError("Not ready to issue")
    }

    const reservation = await reserveIssue(account.id)
    if (reservation instanceof Error) return reservation

    const card = await gridApi().createCard(
      { customerId: cardholder.customerId, fundingSource: cardholder.internalAccountId },
      reservation.issueKey,
    )
    if (card instanceof Error) {
      virtualCardLogger.warn(
        {
          accountId: account.id,
          outcome: "create-card-failed",
          reused: reservation.reused,
          errorName: card.name,
        },
        "virtual card",
      )
      return card
    }

    const attached = await attachCardId(reservation.issueKey, card)
    if (attached instanceof Error) return attached
    virtualCardLogger.info(
      {
        accountId: account.id,
        cardId: card.id,
        outcome: "issued",
        reused: reservation.reused,
      },
      "virtual card",
    )
    return card
  })
  if (issued instanceof Error) return issued

  // The card as created is the state: a card ACTIVE in the create response is ACTIVE at once,
  // with no further card read.
  return buildVirtualCardState(account, { knownCard: issued })
}
