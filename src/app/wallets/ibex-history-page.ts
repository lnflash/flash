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

// The most rows asked for in one call. IBEX documents no maximum, and a silent
// one would look like the end of the list.
export const IBEX_PAGE_LIMIT = 100

// IBEX reads per wallet and page while looking for the row to continue from.
// One is enough unless many payments arrived since the previous page.
export const MAX_READS_PER_WALLET = 5

/**
 * The smallest IBEX page that holds the rows `start` to `end` (0-based,
 * inclusive), or the IBEX_PAGE_LIMIT rows around `start` when none does.
 */
export const ibexPageCovering = (
  start: number,
  end: number,
): { page: number; limit: number } => {
  let limit = end - start + 1
  while (limit < IBEX_PAGE_LIMIT && Math.floor(start / limit) !== Math.floor(end / limit))
    limit++
  limit = Math.min(limit, IBEX_PAGE_LIMIT)
  return { page: Math.floor(start / limit), limit }
}

// IBEX sorts by settlement time, which its published schema leaves out.
// A row without any time is Infinity, so that it keeps its place in its list.
const settledTime = (row: IbexHistoryRow): number => {
  const raw = (row as IbexHistoryRow & { settledAt?: string }).settledAt || row.createdAt
  const time = raw ? new Date(raw).getTime() : NaN
  return Number.isNaN(time) ? Infinity : time
}

type WalletRows = {
  rows: IbexHistoryRow[]
  // The wallet's position before `rows`.
  position: WalletPosition
  // IBEX may hold rows after these.
  mayHaveMore: boolean
}

const readWalletRows = async ({
  walletId,
  from,
  until,
  count,
}: {
  walletId: string
  // Undefined reads from the newest row.
  from: WalletPosition | undefined
  until: number
  count: number
}): Promise<WalletRows | IbexError> => {
  const lastId = from?.lastId ?? ""

  // Where the page starts in `rows`, or -1 when it is not among them.
  const startIn = (rows: IbexHistoryRow[]): number => {
    if (!from) return 0
    if (!lastId) return rows.findIndex((row) => settledTime(row) <= until)
    const lastShown = rows.findIndex((row) => row.id === lastId)
    return lastShown < 0 ? -1 : lastShown + 1
  }

  // Read the last shown row again, to continue right after it.
  const start = Math.max(0, (from?.shown ?? 0) - 1)
  let next = ibexPageCovering(start, start + count - (lastId ? 0 : 1))
  const firstIndex = next.page * next.limit
  let rows: IbexHistoryRow[] = []

  for (let read = 1; ; read++) {
    const { page, limit } = next
    const batch = await Ibex.getAccountTransactions({
      account_id: walletId,
      limit,
      page,
      sort: "settledAt",
    })
    if (batch instanceof IbexError) {
      // IBEX has no account for a wallet that was never used: no history.
      if (batch.httpCode !== 404) return batch
      return { rows: [], position: { shown: 0, lastId: "" }, mayHaveMore: false }
    }

    const known = new Set(rows.map((row) => row.id))
    rows = [...rows, ...batch.filter((row) => !row.id || !known.has(row.id))]

    const reachedEnd = batch.length < limit
    let pageStart = startIn(rows)
    const available = pageStart < 0 ? 0 : rows.length - pageStart

    if (reachedEnd || available >= count || read >= MAX_READS_PER_WALLET) {
      if (pageStart < 0) {
        if (lastId) {
          baseLogger.warn(
            { walletId, shown: from?.shown, reads: read },
            "wallet history: last shown row not found, continuing by its time",
          )
        }
        pageStart = rows.findIndex((row) => settledTime(row) <= until)
        if (pageStart < 0) pageStart = rows.length
      }
      return {
        rows: rows.slice(pageStart, pageStart + count),
        position: { shown: lastId ? firstIndex + pageStart : 0, lastId },
        mayHaveMore: !reachedEnd || rows.length > pageStart + count,
      }
    }

    // Many rows arrived: go on in the largest steps.
    const nextStart = (page + 1) * limit
    next = ibexPageCovering(nextStart, nextStart + IBEX_PAGE_LIMIT - 1)
  }
}

export type IbexHistoryPage<T> = {
  // Each row with the position to continue from after it.
  entries: { row: IbexHistoryRow; item: T; position: IbexHistoryPosition }[]
  // The next rows, already read but not part of this page.
  lookahead: IbexHistoryRow[]
  startPosition: IbexHistoryPosition
  endPosition: IbexHistoryPosition
  hasNextPage: boolean
}

/**
 * The `first` newest settled rows after `after`, over all `walletIds`. A row
 * `toItem` has nothing to show for is passed over.
 *
 * On the first page a wallet IBEX fails to answer for is left out, so the
 * others still show; the page then reports a next one, which asks for it
 * again. A later page fails instead, so that no rows are skipped silently.
 */
export const readIbexHistoryPage = async <T>({
  walletIds,
  first,
  after,
  toItem,
}: {
  walletIds: string[]
  first: number
  after?: IbexHistoryPosition
  toItem: (row: IbexHistoryRow) => T | undefined
}): Promise<IbexHistoryPage<T> | IbexError> => {
  const reads = await Promise.all(
    walletIds.map((walletId) =>
      readWalletRows({
        walletId,
        from: after?.wallets[walletId],
        until: after?.until ?? Infinity,
        // One row more than asked for tells whether there is a next page.
        count: Math.min(first + 1, IBEX_PAGE_LIMIT),
      }),
    ),
  )

  const failed = reads.find((read): read is IbexError => read instanceof IbexError)
  if (failed && after) return failed

  const queues = reads.flatMap((read, i) =>
    read instanceof IbexError ? [] : [{ walletId: walletIds[i], ...read, taken: 0 }],
  )

  // A wallet that failed is not in the position: the next page reads it whole.
  const newestTimes = queues.flatMap(({ rows }) =>
    rows.map(settledTime).filter(Number.isFinite),
  )
  const startPosition: IbexHistoryPosition = {
    until:
      after?.until ?? (newestTimes.length > 0 ? Math.max(...newestTimes) : Date.now()),
    wallets: Object.fromEntries(
      queues.map(({ walletId, position }) => [walletId, position]),
    ),
  }

  let position = startPosition
  const entries: IbexHistoryPage<T>["entries"] = []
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
      const time = settledTime(row)
      const { shown } = startPosition.wallets[newest.walletId]
      position = {
        until: Number.isFinite(time) ? time : position.until,
        wallets: {
          ...position.wallets,
          [newest.walletId]: { shown: shown + newest.taken, lastId: row.id },
        },
      }
    }
    const item = toItem(row)
    if (item !== undefined) entries.push({ row, item, position })
  }

  return {
    entries,
    lookahead: queues.flatMap((queue) => queue.rows.slice(queue.taken)),
    startPosition,
    endPosition: position,
    hasNextPage:
      queues.some((queue) => queue.taken < queue.rows.length || queue.mayHaveMore) ||
      (failed !== undefined && entries.length > 0),
  }
}
