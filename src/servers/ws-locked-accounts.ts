import { ErrorLevel } from "@domain/shared"
import { baseLogger } from "@services/logger"
import { AccountsRepository } from "@services/mongoose"
import { recordExceptionInCurrentSpan } from "@services/tracing"

export const LOCKED_SWEEP_INTERVAL_MS = 60_000

// graphql-ws's own code for a refused connection. Its client does not retry it.
export const FORBIDDEN_CLOSE_CODE = 4403

type ClosableSocket = { close: (code?: number, reason?: string) => void }

/**
 * Closes the websocket connections of accounts that get locked or closed while connected.
 *
 * The HTTP api looks at the account on every request; a websocket is authorized
 * once and can then stay open for days, still delivering balance and payment
 * updates. So the open connections are checked against the database every minute,
 * with one query for all of them.
 */
export const LockedAccountSockets = () => {
  const sockets = new Map<ClosableSocket, AccountId>()

  const track = (socket: ClosableSocket, accountId: AccountId): void => {
    sockets.set(socket, accountId)
  }

  const untrack = (socket: ClosableSocket): void => {
    sockets.delete(socket)
  }

  // Never throws: a failed sweep is recorded and the next one tries again.
  const sweep = async (): Promise<number> => {
    if (sockets.size === 0) return 0

    const locked = await AccountsRepository().listAccessEndedIds([
      ...new Set(sockets.values()),
    ])
    if (locked instanceof Error) {
      recordExceptionInCurrentSpan({ error: locked, level: ErrorLevel.Warn })
      baseLogger.warn({ err: locked }, "could not check websocket accounts for locks")
      return 0
    }

    const lockedIds = new Set(locked)
    let closed = 0
    for (const [socket, accountId] of sockets) {
      if (!lockedIds.has(accountId)) continue
      sockets.delete(socket)
      socket.close(FORBIDDEN_CLOSE_CODE, "Forbidden")
      closed += 1
    }
    return closed
  }

  const start = (): NodeJS.Timeout => {
    const timer = setInterval(sweep, LOCKED_SWEEP_INTERVAL_MS)
    timer.unref()
    return timer
  }

  return { track, untrack, sweep, start }
}
