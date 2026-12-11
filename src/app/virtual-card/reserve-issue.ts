import { GridCardExistsError, GridUnavailableError } from "@services/grid/errors"
import {
  DuplicateKeyError,
  IssueStore,
  issueKeyFor,
  mongoIssueStore,
} from "@services/mongoose/grid-cards"
import { IGridCardRecord } from "@services/mongoose/schema"

export type IssueReservation = { issueKey: string; reused: boolean }

export type IssuedCardRow = IGridCardRecord & { cardId: string }

export const hasCardId = (row: IGridCardRecord): row is IssuedCardRow =>
  typeof row.cardId === "string" && row.cardId.length > 0

const MAX_ROUNDS = 3

// PLAN section 4 (Card issue). Rows are never deleted, CLOSED is final, at most one live row
// per account (partial unique index) and `issueKey` is unique. A row is inserted only when no
// live row exists, so every older row is CLOSED and the keys run 1..k; k + 1 is new. A stale
// count can only hit a CLOSED key, which the duplicate re-read detects. Every caller returns
// the key of the one live row, and the provider returns one card per key.
export const reserveIssueWith = async (
  store: IssueStore,
  accountId: string,
): Promise<IssueReservation | GridCardExistsError | GridUnavailableError | Error> => {
  for (let round = 0; round < MAX_ROUNDS; round++) {
    // 1. A live row: with a card id the account already holds a card; a PENDING row is a
    //    reservation an earlier tap made, reused with its key.
    const live = await store.findLive(accountId)
    if (live instanceof Error) return live
    if (live !== undefined) {
      if (hasCardId(live)) return new GridCardExistsError("The account holds a card")
      return { issueKey: live.issueKey, reused: true }
    }

    // 2. The next key.
    const closed = await store.countClosed(accountId)
    if (closed instanceof Error) return closed
    const issueKey = issueKeyFor(accountId, closed + 1)

    // 3. Reserve it.
    const inserted = await store.insertPending(accountId, issueKey)
    if (!(inserted instanceof Error)) return { issueKey, reused: false }
    if (!(inserted instanceof DuplicateKeyError)) return inserted

    // 4. A racing caller made the live row after step 1 (with or without a card id by now):
    //    take its key. None means a stale count hit a CLOSED key: next round.
    const raced = await store.findLive(accountId)
    if (raced instanceof Error) return raced
    if (raced !== undefined) return { issueKey: raced.issueKey, reused: true }
  }
  // 5.
  return new GridUnavailableError("Could not reserve a card issue")
}

export const reserveIssue = (accountId: string) =>
  reserveIssueWith(mongoIssueStore, accountId)
