import { GridConfig } from "@config"
import { gridApi } from "@services/grid"
import { GridInvalidInputError, GridUnavailableError } from "@services/grid/errors"
import { findLiveCardByAccountId } from "@services/mongoose/grid-cards"

import { hasCardId, loadCardholder, virtualCardLogger } from "./common"
import { VirtualCardPurchase, toPurchase } from "./get-state"

export const PURCHASE_PAGE_DEFAULT = 20
export const PURCHASE_PAGE_MIN = 1
export const PURCHASE_PAGE_MAX = 50
// The provider's cursor is opaque. It is passed through as is, kept out of log lines, and
// refused past this length so a caller cannot push an arbitrary payload to the provider. It
// does appear in trace span attributes: the grid span wrapper records the keys of
// listCardTransactions' first argument, and the GraphQL instrumentation records the query
// variables. That is acceptable: a cursor is not personal data, and it reads nothing without
// the caller's own session, since the card id comes from the caller's stored row and every
// returned row is checked against that card.
export const PURCHASE_CURSOR_MAX_LENGTH = 512

export type VirtualCardPurchasePage = {
  purchases: VirtualCardPurchase[]
  // Absent when there is no older page.
  nextCursor?: string
}

const emptyPage = (): VirtualCardPurchasePage => ({ purchases: [] })

// The card's purchase history, newest first, one page at a time. The same gates as the
// state read: the feature off or no issued card is an empty page, not an error. The card id
// always comes from the caller's own stored row, never from input.
export const listVirtualCardPurchases = async ({
  account,
  first = PURCHASE_PAGE_DEFAULT,
  after,
}: {
  account: Account
  first?: number
  after?: string
}): Promise<VirtualCardPurchasePage | Error> => {
  if (
    !Number.isInteger(first) ||
    first < PURCHASE_PAGE_MIN ||
    first > PURCHASE_PAGE_MAX
  ) {
    return new GridInvalidInputError("The page size is out of range")
  }
  if (
    after !== undefined &&
    (after.length === 0 || after.length > PURCHASE_CURSOR_MAX_LENGTH)
  ) {
    return new GridInvalidInputError("The page cursor is not valid")
  }

  if (GridConfig.enabled !== true) return emptyPage()

  const cardholder = await loadCardholder(account.id)
  if (cardholder instanceof Error) return cardholder
  // The state read shows purchases only once the identity check is approved.
  if (cardholder === undefined || cardholder.kycStatus !== "APPROVED") return emptyPage()

  const row = await findLiveCardByAccountId(account.id)
  if (row instanceof Error) return row
  if (row === undefined || !hasCardId(row)) return emptyPage()

  const page = await gridApi().listCardTransactions({
    cardId: row.cardId,
    limit: first,
    ...(after === undefined ? {} : { cursor: after }),
  })
  if (page instanceof Error) return page

  // The provider decides how a cursor and the card id combine, so a cursor taken from another
  // card's listing must not be able to widen the read. Every row must name the caller's own
  // card; one that does not fails the whole page rather than returning a partial one.
  if (page.data.some((transaction) => transaction.cardId !== row.cardId)) {
    virtualCardLogger.error({ outcome: "history-foreign-card-row" }, "virtual card")
    return new GridUnavailableError("The purchase history could not be read")
  }

  const result: VirtualCardPurchasePage = { purchases: page.data.map(toPurchase) }
  if (page.hasMore && typeof page.nextCursor === "string" && page.nextCursor.length > 0) {
    result.nextCursor = page.nextCursor
  }
  return result
}
