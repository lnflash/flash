import { GridConfig } from "@config"
import { CardLoadNotAllowedError, CardLoadOffError } from "@services/grid/errors"
import { CardFundingRail, cardFundingRail } from "@services/grid/funding-rail"
import { GridCardLoadState } from "@services/mongoose/schema"

const DAY_MS = 24 * 60 * 60 * 1000

// PLAN section 3, the gate for a new load, cheapest checks first: loading switched on, the
// account on the allowlist (empty or absent means nobody), a rail configured. It reads no
// IBEX and calls no provider. Open loads do not pass through it: the reconciler finishes
// them whatever it says.
export const loadGate = (
  account: Pick<Account, "id">,
  rail: () => CardFundingRail | undefined = cardFundingRail,
): true | CardLoadOffError | CardLoadNotAllowedError => {
  const load = GridConfig.load
  if (load?.enabled !== true) return new CardLoadOffError("Loading is off")
  const allowed = Array.isArray(load.allowedAccountIds) ? load.allowedAccountIds : []
  if (!allowed.includes(account.id)) {
    return new CardLoadNotAllowedError("Loading is not open to this account")
  }
  if (rail() === undefined) return new CardLoadOffError("No rail")
  return true
}

// The start of the load day that holds `now`: the latest `dayStartUtcHour` o'clock UTC at
// or before it (05:00 UTC is midnight in Jamaica).
export const startOfLoadDay = (now: Date): Date => {
  const hour = GridConfig.load?.dayStartUtcHour ?? 0
  const start = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), hour)
  return new Date(start > now.getTime() ? start - DAY_MS : start)
}

export type VirtualCardLoadStatus =
  | "PENDING"
  | "DONE"
  | "RETURNED"
  | "FAILED"
  | "CHECKING"

// PLAN section 4: what the app sees of a load's state.
export const loadStatusOf = (state: GridCardLoadState): VirtualCardLoadStatus => {
  switch (state) {
    case "CREDITED":
      return "DONE"
    case "REFUNDED":
      return "RETURNED"
    case "FAILED":
      return "FAILED"
    case "NEEDS_REVIEW":
      return "CHECKING"
    default:
      return "PENDING"
  }
}
