import { randomUUID } from "crypto"

import { GridInvalidInputError, GridTestOnlyError } from "@services/grid/errors"
import { gridSandboxTools } from "@services/grid"

import { checkEnabled, dollarAccountIdOf, loadIssuedCard } from "./common"
import { VirtualCardState, buildVirtualCardState } from "./get-state"

export const TEST_MONEY_MIN_CENTS = 1
export const TEST_MONEY_MAX_CENTS = 50000

// Sandbox only: funds the card's dollar account. A fresh key per tap (test money only).
export const testAddMoney = async ({
  account,
  amountCents,
}: {
  account: Account
  amountCents: number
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
  const issued = await loadIssuedCard(account.id)
  if (issued instanceof Error) return issued

  const dollarAccountId = await dollarAccountIdOf(issued.cardholder)
  if (dollarAccountId instanceof Error) return dollarAccountId
  const funded = await tools.fundInternalAccount(
    dollarAccountId,
    amountCents,
    `flash-fund-${randomUUID()}`,
  )
  if (funded instanceof Error) return funded
  return buildVirtualCardState(account)
}
