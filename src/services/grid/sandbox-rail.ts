import { GridSandboxApi } from "./api"
import {
  GridApiError,
  GridTimeoutError,
  GridUnavailableError,
  GridUnreadableResponseError,
} from "./errors"
import type { CardFundingRail, RailCreditArgs, RailOutcome } from "./funding-rail"

// PLAN section 2. The sandbox fund call takes no idempotency parameter in the spec, so the
// rail is not repeat safe and sends exactly one request per credit. Only a definite refusal
// (400, 401, 403, 404) is "rejected"; anything that cannot tell credited from not credited
// is "unknown", and a 2xx is "credited" even when its body cannot be read.
const REJECTED_STATUSES = new Set([400, 401, 403, 404])

const isSuccess = (status: number | undefined): boolean =>
  status !== undefined && status >= 200 && status < 300

const fromError = (err: unknown): RailOutcome => {
  if (err instanceof GridApiError) {
    if (isSuccess(err.status)) return { kind: "credited" }
    if (REJECTED_STATUSES.has(err.status)) {
      const code = err.code && err.code !== "UNKNOWN" ? err.code : `HTTP_${err.status}`
      return { kind: "rejected", code, status: err.status }
    }
    return { kind: "unknown", code: `HTTP_${err.status}` }
  }
  if (err instanceof GridUnreadableResponseError) {
    if (isSuccess(err.status)) return { kind: "credited" }
    return { kind: "unknown", code: "UNREADABLE" }
  }
  if (err instanceof GridTimeoutError) return { kind: "unknown", code: "TIMEOUT" }
  if (err instanceof GridUnavailableError) return { kind: "unknown", code: "UNAVAILABLE" }
  return { kind: "unknown", code: "ERROR" }
}

export const createSandboxRail = ({
  tools,
  failAmountCents,
}: {
  tools: Pick<GridSandboxApi, "fundInternalAccount">
  failAmountCents: number
}): CardFundingRail => ({
  name: "sandbox",
  repeatSafe: false,
  credit: async ({
    loadId,
    key,
    dollarAccountId,
    amountCents,
  }: RailCreditArgs): Promise<RailOutcome> => {
    if (failAmountCents > 0 && amountCents === failAmountCents) {
      return { kind: "rejected", code: "SANDBOX_SIMULATED" }
    }
    try {
      const funded = await tools.fundInternalAccount(dollarAccountId, amountCents, key, {
        description: "flash-load-" + loadId.slice(0, 8),
        retry: "never",
      })
      if (funded instanceof Error) return fromError(funded)
      return { kind: "credited" }
    } catch (err) {
      return fromError(err)
    }
  },
  // The sandbox has no way to find a credit by key: every check is unknown, and nothing is
  // called.
  check: async (): Promise<RailOutcome> => ({ kind: "unknown", code: "NO_CHECK" }),
})
