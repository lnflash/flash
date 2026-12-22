/**
 * The cursor of a wallet history page (see ibex-history-page.ts): where the list
 * was left. Kept apart from the IBEX client so that arguments can be checked
 * without loading it.
 */

export type WalletPosition = {
  // Rows of this wallet already shown, when the cursor was made.
  shown: number
  // IBEX transaction id of the last of them; empty when none was shown yet.
  lastId: string
}

export type IbexHistoryPosition = {
  // Settlement time (ms) of the last row shown. A wallet row newer than this
  // that was not shown arrived later, and belongs to a fresh first page.
  until: number
  wallets: Record<string, WalletPosition>
}

const CURSOR_PREFIX = "h1."
const MAX_CURSOR_LENGTH = 4_096
const MAX_CURSOR_WALLETS = 20
const MAX_SHOWN = 1_000_000
const IdRegex = /^[\w-]{1,64}$/

export const encodeIbexHistoryCursor = ({
  until,
  wallets,
}: IbexHistoryPosition): string => {
  const entries = Object.entries(wallets).map(([walletId, { shown, lastId }]) => [
    walletId,
    shown,
    lastId,
  ])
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
  if (!Number.isSafeInteger(until) || until < 0) return undefined
  if (entries.length > MAX_CURSOR_WALLETS) return undefined

  const wallets = new Map<string, WalletPosition>()
  for (const entry of entries) {
    if (!Array.isArray(entry) || entry.length !== 3) return undefined
    const [walletId, shown, lastId] = entry
    if (typeof walletId !== "string" || !IdRegex.test(walletId)) return undefined
    if (!Number.isInteger(shown) || shown < 0 || shown > MAX_SHOWN) return undefined
    if (typeof lastId !== "string") return undefined
    if (lastId === "" ? shown !== 0 : !IdRegex.test(lastId)) return undefined
    wallets.set(walletId, { shown, lastId })
  }
  return { until, wallets: Object.fromEntries(wallets) }
}
