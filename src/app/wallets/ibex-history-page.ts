import Ibex from "@services/ibex/client"
import { IbexError } from "@services/ibex/errors"
import { baseLogger } from "@services/logger"
import { GResponse200 } from "ibex-client"

import { IbexHistoryPosition, WalletPosition } from "./ibex-history-cursor"

/**
 * Forward paging over the settled IBEX history of one or more wallets, newest
 * first, as one list.
 *
 * IBEX only pages by offset (`page * limit`) and only sorts by settlement time.
 * Rows that share a settlement time come back in another order for every
 * `limit` and even move between pages of one `limit`. That is common: IBEX gives
 * most payments from before March 2025 one placeholder time in April 2023.
 *
 * So the order here is our own (compareRows), and a cursor holds, for each
 * wallet, the last row shown. Offsets only say where to start reading. Rows read
 * by offset are used while their time sets them apart from the rows around
 * them. Where it does not, the wallet's whole history is read and sorted here.
 */

export type IbexHistoryRow = GResponse200[number]

// The most rows asked for in one call. IBEX documents no maximum, and a silent
// one would look like the end of the list.
export const IBEX_PAGE_LIMIT = 100

// Reads by offset per wallet and page, before its whole history is read instead.
// One is enough unless many payments arrived since the previous page.
export const MAX_READS_PER_WALLET = 5

// Rows read beyond the ones needed, so that a few new payments between two pages
// do not take a second read.
const SPARE_ROWS = 5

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

const timeOf = (raw: string | undefined): number => {
  const time = raw ? new Date(raw).getTime() : NaN
  return Number.isNaN(time) ? 0 : time
}

const createdTime = (row: IbexHistoryRow): number => timeOf(row.createdAt)

// IBEX sorts by settlement time, which its published schema leaves out.
const settledTime = (row: IbexHistoryRow): number =>
  timeOf((row as IbexHistoryRow & { settledAt?: string }).settledAt || row.createdAt)

type RowKey = { settledAt: number; createdAt: number; id: string }

const keyOf = (row: IbexHistoryRow): RowKey => ({
  settledAt: settledTime(row),
  createdAt: createdTime(row),
  id: row.id ?? "",
})

// Newest first. Never equal for two rows, so every read gives one same order.
const compareKeys = (a: RowKey, b: RowKey): number =>
  b.settledAt - a.settledAt ||
  b.createdAt - a.createdAt ||
  (a.id < b.id ? 1 : a.id > b.id ? -1 : 0)

const inOrder = (rows: IbexHistoryRow[]): IbexHistoryRow[] =>
  [...rows].sort((a, b) => compareKeys(keyOf(a), keyOf(b)))

type WalletRows = {
  // The next rows, at most as many as asked for.
  rows: IbexHistoryRow[]
  // The wallet's position before `rows`.
  position: WalletPosition
  // The wallet has rows after these.
  hasMore: boolean
}

const NOTHING_SHOWN: WalletPosition = { shown: 0 }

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
  const last = from?.last
  const isNext = (row: IbexHistoryRow): boolean => {
    if (last) return compareKeys(last, keyOf(row)) < 0
    return !from || settledTime(row) <= until
  }

  // `rows` in order and complete from the first next row on, `offset` rows after
  // the wallet's newest.
  const take = (rows: IbexHistoryRow[], offset: number, more: boolean): WalletRows => {
    const next = rows.filter(isNext)
    return {
      rows: next.slice(0, count),
      position: last
        ? { shown: offset + rows.length - next.length, last }
        : NOTHING_SHOWN,
      hasMore: more || next.length > count,
    }
  }

  const known = last && recentHistories.get(walletId, last.id)
  if (known) return take(known, 0, false)

  const byOffset = await readByOffset({
    walletId,
    start: Math.max(0, (from?.shown ?? 0) - 2),
    end: (from?.shown ?? 0) + count + SPARE_ROWS,
    newestNext: last?.settledAt ?? (from ? until : Infinity),
    isEnough: (rows) => rows.filter(isNext).length >= count,
  })
  if (byOffset instanceof IbexError) {
    // IBEX has no account for a wallet that was never used: no history.
    if (byOffset.httpCode !== 404) return byOffset
    return { rows: [], position: NOTHING_SHOWN, hasMore: false }
  }
  if (byOffset) return take(byOffset.rows, byOffset.offset, byOffset.hasMore)

  const startedAt = Date.now()
  const all = await Ibex.getAccountTransactions({
    account_id: walletId,
    limit: 0,
    page: 0,
    sort: "settledAt",
  })
  if (all instanceof IbexError) return all
  baseLogger.info(
    { walletId, rows: all.length, durationMs: Date.now() - startedAt },
    "wallet history: read whole, settlement times are shared",
  )
  const rows = inOrder(all)
  recentHistories.set(walletId, rows)
  return take(rows, 0, false)
}

/**
 * Histories that were read whole, kept for the pages someone scrolls through
 * next. One that holds the last row shown holds every row after it too, however
 * old the copy is: payments that arrived since are newer.
 */
const HISTORY_TTL_MS = 2 * 60 * 1000
const MAX_KEPT_ROWS = 20_000

const recentHistories = (() => {
  // Oldest first.
  const kept = new Map<string, { rows: IbexHistoryRow[]; expiresAt: number }>()

  const dropUntilFits = () => {
    let total = 0
    for (const { rows } of kept.values()) total += rows.length
    for (const [walletId, { rows, expiresAt }] of kept) {
      if (total <= MAX_KEPT_ROWS && expiresAt > Date.now()) break
      kept.delete(walletId)
      total -= rows.length
    }
  }

  return {
    get: (walletId: string, lastId: string): IbexHistoryRow[] | undefined => {
      dropUntilFits()
      const rows = kept.get(walletId)?.rows
      return rows?.some((row) => row.id === lastId) ? rows : undefined
    },
    set: (walletId: string, rows: IbexHistoryRow[]) => {
      kept.delete(walletId)
      kept.set(walletId, { rows, expiresAt: Date.now() + HISTORY_TTL_MS })
      dropUntilFits()
    },
    clear: () => kept.clear(),
  }
})()

export const forgetRecentHistories = recentHistories.clear

/**
 * The rows around `start` to `end` in our order, read until they are enough.
 * Undefined when offsets cannot give them reliably (see the top of this file).
 */
const readByOffset = async ({
  walletId,
  start,
  end,
  newestNext,
  isEnough,
}: {
  walletId: string
  start: number
  end: number
  // No wanted row settled later than this.
  newestNext: number
  isEnough: (rows: IbexHistoryRow[]) => boolean
}): Promise<
  { rows: IbexHistoryRow[]; offset: number; hasMore: boolean } | IbexError | undefined
> => {
  const { page: firstPage, limit } = ibexPageCovering(start, end)
  const rows: IbexHistoryRow[] = []

  for (let page = firstPage; page < firstPage + MAX_READS_PER_WALLET; page++) {
    const batch = await Ibex.getAccountTransactions({
      account_id: walletId,
      limit,
      page,
      sort: "settledAt",
    })
    if (batch instanceof IbexError) return batch

    // The rows before this read must all be too new to be wanted.
    if (page === firstPage && page > 0) {
      if (batch.length === 0 || settledTime(batch[0]) <= newestNext) return undefined
    }
    // Rows of one time on both sides of a page end can repeat or be missing.
    const times = [...rows.slice(-1), ...batch].map(settledTime)
    if (rows.length > 0 && batch.length > 0 && times[0] === times[1]) return undefined
    if (times.some((time, i) => i > 0 && time > times[i - 1])) return undefined
    rows.push(...batch)

    const offset = firstPage * limit
    if (batch.length < limit) return { rows: inOrder(rows), offset, hasMore: false }

    // More rows with the time of the last one may follow.
    const lastTime = settledTime(rows[rows.length - 1])
    const complete = rows.filter((row) => settledTime(row) > lastTime)
    if (isEnough(complete)) return { rows: inOrder(complete), offset, hasMore: true }
    if (complete.length < rows.length - 1) return undefined
  }
  return undefined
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
 * again. A later page fails instead, so that no rows are skipped silently, and
 * so does a first page with nothing to show: it is not an empty history.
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
        count: first + 1,
      }),
    ),
  )

  const failed = reads.find((read): read is IbexError => read instanceof IbexError)
  const readAnyRows = reads.some(
    (read) => !(read instanceof IbexError) && read.rows.length > 0,
  )
  if (failed && (after || !readAnyRows)) return failed

  const queues = reads.flatMap((read, i) =>
    read instanceof IbexError ? [] : [{ walletId: walletIds[i], ...read, taken: 0 }],
  )

  // A wallet that failed is not in the position: the next page reads it whole.
  const newestTimes = queues.flatMap(({ rows }) => rows.slice(0, 1).map(settledTime))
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
    const last = keyOf(row)
    const { shown } = startPosition.wallets[newest.walletId]
    position = {
      until: last.settledAt,
      wallets: {
        ...position.wallets,
        [newest.walletId]: { shown: shown + newest.taken, last },
      },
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
      queues.some((queue) => queue.taken < queue.rows.length || queue.hasMore) ||
      failed !== undefined,
  }
}
