/**
 * The cursor of a wallet history page (see ibex-history-page.ts): where each
 * wallet's list was left. Kept apart from the IBEX client so that arguments can
 * be checked without loading it.
 */

export type WalletPosition = {
  // Rows of this wallet already shown, when the cursor was made.
  shown: number
  // IBEX transaction id of the last of them.
  lastId: string
}

export type IbexHistoryPosition = Record<string, WalletPosition>

const CURSOR_PREFIX = "h1."
const MAX_CURSOR_LENGTH = 4_096
const MAX_CURSOR_WALLETS = 20
const MAX_SHOWN = 1_000_000
const IdRegex = /^[\w-]{1,64}$/

export const START_OF_HISTORY: IbexHistoryPosition = {}

export const encodeIbexHistoryCursor = (position: IbexHistoryPosition): string => {
  const entries = Object.entries(position).map(([walletId, { shown, lastId }]) => [
    walletId,
    shown,
    lastId,
  ])
  return CURSOR_PREFIX + Buffer.from(JSON.stringify(entries)).toString("base64url")
}

// The cursor comes back from the client, so it is only trusted to say where to
// read: the wallets that are read are always the caller's own.
export const decodeIbexHistoryCursor = (
  cursor: string,
): IbexHistoryPosition | undefined => {
  if (!cursor.startsWith(CURSOR_PREFIX) || cursor.length > MAX_CURSOR_LENGTH)
    return undefined

  let entries: unknown
  try {
    entries = JSON.parse(
      Buffer.from(cursor.slice(CURSOR_PREFIX.length), "base64url").toString("utf8"),
    )
  } catch {
    return undefined
  }
  if (!Array.isArray(entries) || entries.length > MAX_CURSOR_WALLETS) return undefined

  const position = new Map<string, WalletPosition>()
  for (const entry of entries) {
    if (!Array.isArray(entry) || entry.length !== 3) return undefined
    const [walletId, shown, lastId] = entry
    if (typeof walletId !== "string" || !IdRegex.test(walletId)) return undefined
    if (typeof lastId !== "string" || !IdRegex.test(lastId)) return undefined
    if (!Number.isInteger(shown) || shown < 1 || shown > MAX_SHOWN) return undefined
    position.set(walletId, { shown, lastId })
  }
  return Object.fromEntries(position)
}
