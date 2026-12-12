import { GridConfig } from "@config"
import { gridSandboxTools } from "@services/grid"

import { createSandboxRail } from "./sandbox-rail"

// PLAN section 2: the one seam that credits the card's dollar account. The Flash half calls
// `cardFundingRail()` and never imports a rail implementation directly.
export type RailCreditArgs = {
  loadId: string
  key: string
  dollarAccountId: string
  amountCents: number
}

export type RailOutcome =
  // the card's account holds the money
  | { kind: "credited"; reference?: string }
  // definite: nothing was credited. `status` is the HTTP status when the provider answered
  // one (a 401 or 403 is our credentials, not the load).
  | { kind: "rejected"; code: string; status?: number }
  // the answer cannot tell credited from not credited (timeout, 5xx, 409, 429, ...)
  | { kind: "unknown"; code: string }

export interface CardFundingRail {
  readonly name: string
  // may credit() run again with the same key?
  readonly repeatSafe: boolean
  credit(args: RailCreditArgs): Promise<RailOutcome>
  check(args: RailCreditArgs & { since: Date }): Promise<RailOutcome>
}

// The rail, or undefined when none is configured. It does not read `load.enabled` or the
// allowlist: open loads must still finish after loading is switched off; the gate for a new
// load is separate.
export const cardFundingRail = (): CardFundingRail | undefined => {
  if (GridConfig.enabled !== true) return undefined
  if (GridConfig.load?.rail !== "sandbox") return undefined
  const tools = gridSandboxTools()
  if (tools === undefined) return undefined
  return createSandboxRail({
    tools,
    failAmountCents: GridConfig.load.sandboxFailAmountCents ?? 0,
  })
}
