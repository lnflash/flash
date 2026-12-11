import { gridApi } from "@services/grid"
import { GridApiError } from "@services/grid/errors"
import { GridCard } from "@services/grid/types"

import { checkEnabled, loadIssuedCard, virtualCardLogger } from "./common"
import { VirtualCardState, buildVirtualCardState } from "./get-state"

const FREEZE_SUBSTATUS = "END_USER_REQUEST"
const FREEZE_REASON = "Cardholder request"

// Freeze is a desired state. The status update is never retried by the client, so a 409 is
// followed by a read: a card already in the asked state counts as success.
export const freezeVirtualCard = async ({
  account,
  frozen,
}: {
  account: Account
  frozen: boolean
}): Promise<VirtualCardState | Error> => {
  const enabled = checkEnabled()
  if (enabled instanceof Error) return enabled
  const issued = await loadIssuedCard(account.id)
  if (issued instanceof Error) return issued

  const api = gridApi()
  const target = frozen ? "FROZEN" : "ACTIVE"
  let card: GridCard | Error = await api.updateCardStatus(issued.row.cardId, {
    status: target,
    substatus: FREEZE_SUBSTATUS,
    reason: FREEZE_REASON,
  })
  if (card instanceof GridApiError && card.status === 409) {
    const conflict = card
    const current = await api.getCard(issued.row.cardId)
    if (current instanceof Error) return current
    card = current.status === target ? current : conflict
  }
  if (card instanceof Error) {
    virtualCardLogger.warn(
      {
        accountId: account.id,
        cardId: issued.row.cardId,
        outcome: frozen ? "freeze-failed" : "unfreeze-failed",
        errorName: card.name,
      },
      "virtual card",
    )
    return card
  }
  virtualCardLogger.info(
    {
      accountId: account.id,
      cardId: card.id,
      outcome: frozen ? "frozen" : "unfrozen",
    },
    "virtual card",
  )
  return buildVirtualCardState(account, { knownCard: card })
}
