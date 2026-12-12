import { GridConfig } from "@config"
import { CouldNotFindError } from "@domain/errors"
import { gridApi } from "@services/grid"
import { GridDisabledError, GridNotReadyError } from "@services/grid/errors"
import { GridInternalAccount, GridPage } from "@services/grid/types"
import { redlock } from "@services/lock"
import { baseLogger } from "@services/logger"
import {
  findCardholderByAccountId,
  setCardholderDollarAccount,
} from "@services/mongoose/grid-cardholders"
import { findLiveCardByAccountId } from "@services/mongoose/grid-cards"
import { IGridCardholderRecord } from "@services/mongoose/schema"

import { IssuedCardRow, hasCardId } from "./reserve-issue"

export { hasCardId }

// Logs account id, card id, outcome and error names only. Never a name, email, IP, URL,
// identifier or body.
export const virtualCardLogger = baseLogger.child({ module: "virtual-card" })

export const checkEnabled = (): true | GridDisabledError =>
  GridConfig.enabled ? true : new GridDisabledError("The card is off")

export type CardLockSignal = { readonly aborted: boolean }

// A per account lock for start and issue. Its own namespace, so it never holds up the
// account lock that payments take. The issue reservation alone guarantees one card; the lock
// only keeps a double tap from doing the work twice.
// `fn` gets redlock's abort signal: `aborted` turns true when the lock could not be
// extended, and a card load makes no further pay or credit after that.
export const withCardLock = async <T>(
  accountId: AccountId,
  fn: (signal: CardLockSignal) => Promise<T>,
): Promise<T | Error> => {
  const result = await redlock({
    path: `locks:virtual-card:${accountId}`,
    asyncFn: async (signal) => fn(signal),
  })
  return result
}

export const loadCardholder = async (
  accountId: AccountId,
): Promise<IGridCardholderRecord | undefined | Error> => {
  const cardholder = await findCardholderByAccountId(accountId)
  if (cardholder instanceof CouldNotFindError) return undefined
  return cardholder
}

export const findUsdAccount = (
  page: GridPage<GridInternalAccount>,
): GridInternalAccount | undefined =>
  page.data.find(
    (account) =>
      account.type === "INTERNAL_FIAT" && account.balance.currency.code === "USD",
  )

// The provider adds a new customer's accounts a moment after the create answers, so
// undefined means "not there yet", not a fault.
export const findDollarAccountId = async (
  customerId: string,
): Promise<string | undefined | Error> => {
  const page = await gridApi().listInternalAccounts({ customerId })
  if (page instanceof Error) return page
  return findUsdAccount(page)?.id
}

// The cardholder's dollar account: the stored id, or the provider's once it exists (then
// stored). GridNotReadyError while the provider has not added it yet.
export const dollarAccountIdOf = async (
  cardholder: IGridCardholderRecord,
): Promise<string | Error> => {
  const stored = cardholder.internalAccountId
  if (typeof stored === "string" && stored.length > 0) return stored
  const found = await findDollarAccountId(cardholder.customerId)
  if (found instanceof Error) return found
  if (found === undefined) return new GridNotReadyError("The dollar account is not ready")
  // The write keeps an id already stored, so return the stored one: two racing reads agree.
  const saved = await setCardholderDollarAccount(cardholder.customerId, found)
  if (saved instanceof Error) return saved
  const kept = saved.internalAccountId
  return typeof kept === "string" && kept.length > 0 ? kept : found
}

// An APPROVED cardholder with a live card the provider has given an id. Anything else is
// the wrong step for reveal, freeze and the test tools.
export const loadIssuedCard = async (
  accountId: AccountId,
): Promise<{ cardholder: IGridCardholderRecord; row: IssuedCardRow } | Error> => {
  const cardholder = await loadCardholder(accountId)
  if (cardholder instanceof Error) return cardholder
  if (cardholder === undefined || cardholder.kycStatus !== "APPROVED") {
    return new GridNotReadyError("No card yet")
  }
  const row = await findLiveCardByAccountId(accountId)
  if (row instanceof Error) return row
  if (row === undefined || !hasCardId(row)) return new GridNotReadyError("No card yet")
  return { cardholder, row }
}
