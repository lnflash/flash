/**
 * The cursor of a wallet history page (see ibex-history-page.ts): where the list
 * was left. Kept apart from the IBEX client so that arguments can be checked
 * without loading it.
 */

export type WalletPosition = {
  // Rows of this wallet already shown, when the cursor was made. Only a hint for
  // where to read: `last` says where to continue.
  shown: number
  // The last of them (times in ms, IBEX transaction id); none was shown without.
  last?: { settledAt: number; createdAt: number; id: string }
}

export type IbexHistoryPosition = {
  // Settlement time (ms) of the last row shown. A wallet row newer than this
  // that was not shown arrived later, and belongs to a fresh first page.
  until: number
  wallets: Record<string, WalletPosition>
}

const CURSOR_PREFIX = "h2."
const MAX_CURSOR_LENGTH = 4_096
const MAX_CURSOR_WALLETS = 20
const MAX_SHOWN = 1_000_000
const IdRegex = /^[\w-]{1,64}$/
// IBEX's schema allows a row without an id.
const LastIdRegex = /^[\w-]{0,64}$/

const isTime = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 0

export const encodeIbexHistoryCursor = ({
  until,
  wallets,
}: IbexHistoryPosition): string => {
  const entries = Object.entries(wallets).map(([walletId, { shown, last }]) =>
    last ? [walletId, shown, last.settledAt, last.createdAt, last.id] : [walletId],
  )
  return (
    CURSOR_PREFIX + Buffer.from(JSON.stringify([until, ...entries])).toString("base64url")
  )
}

// The cursor comes back from the client, so it is only trusted to say where to
// read: the wallets that are read are always the caller's own.
export const decodeIbexHistoryCursor = (
  cursor: string,
): IbexHistoryPosition | undefined => {
  if (!cursor.startsWith(CURSOR_PREFIX) || cursor.length > MAX_CURSOR_LENGTH)
    return undefined

  let decoded: unknown
  try {
    decoded = JSON.parse(
      Buffer.from(cursor.slice(CURSOR_PREFIX.length), "base64url").toString("utf8"),
    )
  } catch {
    return undefined
  }
  if (!Array.isArray(decoded)) return undefined

  const [until, ...entries] = decoded
  if (!isTime(until)) return undefined
  if (entries.length > MAX_CURSOR_WALLETS) return undefined

  const wallets = new Map<string, WalletPosition>()
  for (const entry of entries) {
    if (!Array.isArray(entry)) return undefined
    const [walletId, shown, settledAt, createdAt, id] = entry
    if (typeof walletId !== "string" || !IdRegex.test(walletId)) return undefined
    if (entry.length === 1) {
      wallets.set(walletId, { shown: 0 })
      continue
    }
    if (entry.length !== 5) return undefined
    if (!Number.isInteger(shown) || shown < 1 || shown > MAX_SHOWN) return undefined
    if (!isTime(settledAt) || !isTime(createdAt)) return undefined
    if (typeof id !== "string" || !LastIdRegex.test(id)) return undefined
    wallets.set(walletId, { shown, last: { settledAt, createdAt, id } })
  }
  return { until, wallets: Object.fromEntries(wallets) }
}
