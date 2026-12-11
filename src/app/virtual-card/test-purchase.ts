import { gridApi, gridSandboxTools } from "@services/grid"
import { GridInvalidInputError, GridTestOnlyError } from "@services/grid/errors"

import { checkEnabled, loadIssuedCard } from "./common"
import { VirtualCardState, buildVirtualCardState } from "./get-state"
import {
  FROZEN_DECLINE_SUFFIX,
  TEST_MERCHANTS,
  VirtualCardTestMerchant,
} from "./test-merchants"
import { TEST_MONEY_MAX_CENTS, TEST_MONEY_MIN_CENTS } from "./test-add-money"

// The descriptor for a test purchase: the merchant's base, plus the decline suffix when the
// card is FROZEN. The sandbox approves a frozen card with a plain descriptor, so the suffix is
// what makes a frozen purchase decline the way a real one would.
export const testPurchaseDescriptor = (
  merchant: VirtualCardTestMerchant,
  cardStatus: string,
): string => {
  const base = TEST_MERCHANTS[merchant].descriptor
  return cardStatus === "FROZEN" ? `${base}${FROZEN_DECLINE_SUFFIX}` : base
}

// Sandbox only: one simulated authorization at a merchant from the server table.
export const testPurchase = async ({
  account,
  amountCents,
  merchant,
}: {
  account: Account
  amountCents: number
  merchant: VirtualCardTestMerchant
}): Promise<VirtualCardState | Error> => {
  const tools = gridSandboxTools()
  if (tools === undefined) return new GridTestOnlyError("Test tools are off")
  const enabled = checkEnabled()
  if (enabled instanceof Error) return enabled
  if (
    !Number.isInteger(amountCents) ||
    amountCents < TEST_MONEY_MIN_CENTS ||
    amountCents > TEST_MONEY_MAX_CENTS
  ) {
    return new GridInvalidInputError("The amount is out of range")
  }
  if (!Object.prototype.hasOwnProperty.call(TEST_MERCHANTS, merchant)) {
    return new GridInvalidInputError("Unknown test merchant")
  }
  const issued = await loadIssuedCard(account.id)
  if (issued instanceof Error) return issued

  // Read the card live: the stored status may lag a freeze made a moment ago.
  const card = await gridApi().getCard(issued.row.cardId)
  if (card instanceof Error) return card

  const simulated = await tools.simulateAuthorization(card.id, {
    amountCents,
    descriptor: testPurchaseDescriptor(merchant, card.status),
    mcc: TEST_MERCHANTS[merchant].mcc,
  })
  if (simulated instanceof Error) return simulated
  return buildVirtualCardState(account, { knownCard: card })
}
