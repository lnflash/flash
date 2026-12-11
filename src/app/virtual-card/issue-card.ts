import { gridApi } from "@services/grid"
import { GridApiError, GridNotReadyError } from "@services/grid/errors"
import { GridCard } from "@services/grid/types"
import { attachCardId, findLiveCardByAccountId } from "@services/mongoose/grid-cards"
import { IGridCardholderRecord, IGridCardRecord } from "@services/mongoose/schema"

import { hasCardId } from "./reserve-issue"
import {
  dollarAccountIdOf,
  loadCardholder,
  virtualCardLogger,
  withCardLock,
} from "./common"

// A reservation older than this may outlive the provider's memory of its idempotency key
// (its retention is not documented). Longer than a whole create call with its retries.
export const STALE_RESERVATION_MS = 2 * 60 * 1000

const LIST_LIMIT = 20

// POST /cards for a reserved key, then attach. A fresh reservation re-posts its key: the
// provider replays the card the key made. A stale one first asks the provider for the
// customer's cards and adopts a live one, so a reservation re-posted after the key is
// forgotten can never make a second live card.
export const createOrAdoptCard = async ({
  accountId,
  cardholder,
  issueKey,
  reservedAt,
  now,
  fundingSource,
}: {
  accountId: string
  cardholder: IGridCardholderRecord
  issueKey: string
  reservedAt: Date | undefined
  now: Date
  // The dollar account when the caller has just resolved it; otherwise it is resolved here.
  fundingSource?: string
}): Promise<GridCard | Error> => {
  const api = gridApi()
  let card: GridCard | Error | undefined
  const stale =
    reservedAt === undefined ||
    now.getTime() - reservedAt.getTime() > STALE_RESERVATION_MS
  if (stale) {
    const page = await api.listCards({
      customerId: cardholder.customerId,
      limit: LIST_LIMIT,
    })
    if (page instanceof Error) return page
    card = page.data.find((candidate) => candidate.status !== "CLOSED")
  }
  const adopted = card !== undefined
  if (card === undefined) {
    const funding = fundingSource ?? (await dollarAccountIdOf(cardholder))
    card =
      funding instanceof Error
        ? funding
        : await api.createCard(
            { customerId: cardholder.customerId, fundingSource: funding },
            issueKey,
          )
  }
  if (card instanceof Error) {
    virtualCardLogger.warn(
      { accountId, outcome: "create-card-failed", errorName: card.name },
      "virtual card",
    )
    return card
  }
  const attached = await attachCardId(issueKey, card)
  if (attached instanceof Error) return attached
  virtualCardLogger.info(
    { accountId, cardId: card.id, outcome: adopted ? "adopted" : "issued" },
    "virtual card",
  )
  return card
}

// A provider answer that will not change on a retry: the user must act (tap issue and see
// the mapped error), so the reservation is shown as READY rather than ISSUING.
export const isPermanentRefusal = (error: Error): boolean =>
  error instanceof GridApiError &&
  error.status >= 400 &&
  error.status < 500 &&
  error.status !== 408 &&
  error.status !== 429

// The state read's repair for a reservation the provider never answered (a timeout, or a
// crash between reserve and attach): the same steps as issue, under the same lock, with the
// stored key. Undefined when there is nothing to repair or the lock is busy (another call is
// doing it).
export const recoverPendingIssue = async ({
  accountId,
  now = new Date(),
}: {
  accountId: AccountId
  now?: Date
}): Promise<GridCard | Error | undefined> => {
  const result = await withCardLock(
    accountId,
    async (): Promise<GridCard | Error | undefined> => {
      const cardholder = await loadCardholder(accountId)
      if (cardholder instanceof Error) return cardholder
      if (cardholder === undefined || cardholder.kycStatus !== "APPROVED") {
        return new GridNotReadyError("Not ready to issue")
      }
      const row = await findLiveCardByAccountId(accountId)
      if (row instanceof Error) return row
      if (row === undefined || hasCardId(row)) return undefined
      return createOrAdoptCard({
        accountId,
        cardholder,
        issueKey: row.issueKey,
        reservedAt: reservedAtOf(row),
        now,
      })
    },
  )
  return result
}

export const reservedAtOf = (row: IGridCardRecord): Date | undefined =>
  row.createdAt instanceof Date ? row.createdAt : undefined
