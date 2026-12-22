import Ibex from "@services/ibex/client"
import { IbexError } from "@services/ibex/errors"
import { baseLogger } from "@services/logger"
import { GResponse200 } from "ibex-client"

import { IbexHistoryPosition, WalletPosition } from "./ibex-history-cursor"

/**
 * Forward paging over the settled IBEX history of one or more wallets, newest
 * first, as one list.
 *
 * IBEX only pages by offset (`page * limit`), and a new payment moves every
 * older row down by one. So a cursor holds, for each wallet, how many of its
 * rows were already shown and the id of the last one: the count says where to
 * read, the id says exactly where to continue, whatever arrived in between.
 */

export type IbexHistoryRow = GResponse200[number]

// IBEX reads per wallet and page while looking for the row to continue from.
// One is enough unless many payments arrived since the previous page.
export const MAX_READS_PER_WALLET = 5

/** The smallest IBEX page that holds the rows `start` to `end` (0-based, inclusive). */
export const ibexPageCovering = (
  start: number,
  end: number,
): { page: number; limit: number } => {
  let limit = end - start + 1
  while (Math.floor(start / limit) !== Math.floor(end / limit)) limit++
  return { page: Math.floor(start / limit), limit }
}

type WalletRows = {
  rows: IbexHistoryRow[]
  // How many of the wallet's rows come before `rows`.
  offset: number
  // IBEX may hold rows after these.
  mayHaveMore: boolean
}

const readWalletRows = async ({
  walletId,
  from,
  count,
}: {
  walletId: string
  from: WalletPosition | undefined
  count: number
}): Promise<WalletRows | IbexError> => {
  // Read the last shown row again, to continue right after it.
  const start = from ? from.shown - 1 : 0
  const end = from ? from.shown - 1 + count : count - 1

  let rows: IbexHistoryRow[] = []
  let firstIndex = 0
  let nextStart = start
  let nextEnd = end
  for (let read = 1; ; read++) {
    const { page, limit } = ibexPageCovering(nextStart, nextEnd)
    const batch = await Ibex.getAccountTransactions({
      account_id: walletId,
      limit,
      page,
      sort: "settledAt",
    })
    if (batch instanceof IbexError) {
      // IBEX has no account for a wallet that was never used: no history.
      if (batch.httpCode !== 404) return batch
      return { rows: [], offset: 0, mayHaveMore: false }
    }

    if (read === 1) firstIndex = page * limit
    const known = new Set(rows.map((row) => row.id))
    rows = [...rows, ...batch.filter((row) => !row.id || !known.has(row.id))]

    const reachedEnd = batch.length < limit
    const lastShown = from ? rows.findIndex((row) => row.id === from.lastId) : -1
    const found = !from || lastShown >= 0
    const available = found ? rows.length - (lastShown + 1) : 0

    if (reachedEnd || available >= count || read >= MAX_READS_PER_WALLET) {
      if (!found) {
        baseLogger.warn(
          { walletId, shown: from.shown, reads: read },
          "wallet history: last shown row not found, continuing by its position",
        )
      }
      const skip = found ? lastShown + 1 : Math.max(0, from.shown - firstIndex)
      return {
        rows: rows.slice(skip, skip + count),
        offset: firstIndex + skip,
        mayHaveMore: !reachedEnd || rows.length > skip + count,
      }
    }

    nextStart = (page + 1) * limit
    nextEnd = nextStart + count
  }
}

// Rows come sorted by settlement time, which the published IBEX schema leaves out.
const settledTime = (row: IbexHistoryRow): number => {
  const raw = (row as IbexHistoryRow & { settledAt?: string }).settledAt || row.createdAt
  const time = raw ? new Date(raw).getTime() : NaN
  // A row without a time keeps its place in its wallet's list.
  return Number.isNaN(time) ? Infinity : time
}

export type IbexHistoryPage = {
  // Each row with the position to continue from after it.
  entries: { row: IbexHistoryRow; position: IbexHistoryPosition }[]
  // The next rows, already read but not part of this page.
  lookahead: IbexHistoryRow[]
  hasNextPage: boolean
}

/**
 * The `first` newest settled rows after `after`, over all `walletIds`.
 *
 * On the first page a wallet IBEX fails to answer for is left out, so the
 * others still show; the page then reports a next one, which asks for it
 * again. A later page fails instead, so that no rows are skipped silently.
 */
export const readIbexHistoryPage = async ({
  walletIds,
  first,
  after,
}: {
  walletIds: string[]
  first: number
  after?: IbexHistoryPosition
}): Promise<IbexHistoryPage | IbexError> => {
  // One row more than asked for tells whether there is a next page.
  const reads = await Promise.all(
    walletIds.map((walletId) =>
      readWalletRows({ walletId, from: after?.[walletId], count: first + 1 }),
    ),
  )

  const failed = reads.find((read): read is IbexError => read instanceof IbexError)
  if (failed && after) return failed

  const queues = reads.flatMap((read, i) =>
    read instanceof IbexError ? [] : [{ walletId: walletIds[i], ...read, taken: 0 }],
  )

  let position: IbexHistoryPosition = { ...after }
  const entries: IbexHistoryPage["entries"] = []
  while (entries.length < first) {
    let newest: (typeof queues)[number] | undefined
    for (const queue of queues) {
      if (queue.taken >= queue.rows.length) continue
      if (
        !newest ||
        settledTime(queue.rows[queue.taken]) > settledTime(newest.rows[newest.taken])
      )
        newest = queue
    }
    if (!newest) break

    const row = newest.rows[newest.taken]
    newest.taken += 1
    if (row.id) {
      position = {
        ...position,
        [newest.walletId]: { shown: newest.offset + newest.taken, lastId: row.id },
      }
    }
    entries.push({ row, position })
  }

  return {
    entries,
    lookahead: queues.flatMap((queue) => queue.rows.slice(queue.taken)),
    hasNextPage:
      queues.some((queue) => queue.taken < queue.rows.length || queue.mayHaveMore) ||
      (failed !== undefined && entries.length > 0),
  }
}
