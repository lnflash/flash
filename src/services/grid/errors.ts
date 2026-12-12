import { DomainError, ErrorLevel } from "@domain/shared"

export class GridError extends DomainError {
  readonly level: ErrorLevel = ErrorLevel.Warn
}

// A non-2xx answer from Grid. The message carries the status and Grid's code only, never
// `reason` text that might echo input, never `details`, never a body. `reason` stays
// readable but is not enumerable, so a logger, serializer or error tracker that copies an
// error's own properties never copies it.
export class GridApiError extends GridError {
  readonly status: number
  readonly code: string
  declare readonly reason: string

  constructor({
    status,
    code,
    reason,
  }: {
    status: number
    code: string
    reason: string
  }) {
    super(`Grid API error ${status} ${code}`)
    this.status = status
    this.code = code
    Object.defineProperty(this, "reason", {
      value: reason,
      enumerable: false,
      writable: false,
      configurable: false,
    })
  }
}

export class GridTimeoutError extends GridError {}
export class GridUnavailableError extends GridError {}
// `status` is the HTTP status of the answer whose body would not parse, when there was one:
// a 2xx here means the provider accepted the call even though we cannot read the answer.
export class GridUnreadableResponseError extends GridError {
  readonly status?: number

  constructor(message?: string, status?: number) {
    super(message)
    this.status = status
  }
}
export class GridDisabledError extends GridError {}
export class GridTestOnlyError extends GridError {}
export class GridNotReadyError extends GridError {}
export class GridInvalidInputError extends GridError {}
export class GridTermsOutdatedError extends GridError {}
export class GridCardExistsError extends GridError {}
// The user's cash wallet and the Flash wallet a load would pay into differ in currency, so
// a load is refused before any invoice exists.
export class CardLoadCurrencyMismatchError extends GridError {}

// Card load refusals (PLAN section 3 and 4). Each maps to one code; the words are the app's.
export class CardLoadOffError extends GridError {}
export class CardLoadNotAllowedError extends GridError {}
export class CardLoadTooSmallError extends GridError {}
// `leftTodayCents` is set when the daily total is what refused the load.
export class CardLoadOverLimitError extends GridError {
  readonly leftTodayCents?: number

  constructor(message?: string, leftTodayCents?: number) {
    super(message)
    this.leftTodayCents = leftTodayCents
  }
}
export class CardLoadNotEnoughCashError extends GridError {}
export class CardFrozenError extends GridError {}
export class CardLoadBusyError extends GridError {}

export const VirtualCardErrorCode = {
  Disabled: "VIRTUAL_CARD_DISABLED",
  NotReady: "VIRTUAL_CARD_NOT_READY",
  TermsNeeded: "VIRTUAL_CARD_TERMS_NEEDED",
  IdentityNeeded: "VIRTUAL_CARD_IDENTITY_NEEDED",
  Limit: "VIRTUAL_CARD_LIMIT",
  InvalidState: "VIRTUAL_CARD_INVALID_STATE",
  Unavailable: "VIRTUAL_CARD_UNAVAILABLE",
  TestOnly: "VIRTUAL_CARD_TEST_ONLY",
  InvalidInput: "VIRTUAL_CARD_INVALID_INPUT",
} as const

export type VirtualCardErrorCode =
  (typeof VirtualCardErrorCode)[keyof typeof VirtualCardErrorCode]

const TERMS_CODES = new Set(["CARDHOLDER_AGREEMENT_NOT_ACCEPTED"])
const IDENTITY_CODES = new Set(["CARDHOLDER_KYC_NOT_APPROVED", "CARDHOLDER_INFO_MISSING"])
const LIMIT_CODES = new Set(["CARD_LIMIT_REACHED", "CARDHOLDER_HOLDS_CARD"])

// PLAN section 4. A Grid 400 INVALID_INPUT is our bug, not the user's: UNAVAILABLE.
export const classifyGridError = (e: Error): VirtualCardErrorCode => {
  if (e instanceof GridDisabledError) return VirtualCardErrorCode.Disabled
  if (e instanceof GridTestOnlyError) return VirtualCardErrorCode.TestOnly
  if (e instanceof GridNotReadyError) return VirtualCardErrorCode.NotReady
  if (e instanceof GridInvalidInputError) return VirtualCardErrorCode.InvalidInput
  if (e instanceof GridTermsOutdatedError) return VirtualCardErrorCode.TermsNeeded
  if (e instanceof GridCardExistsError) return VirtualCardErrorCode.Limit
  if (e instanceof GridApiError) {
    if (TERMS_CODES.has(e.code)) return VirtualCardErrorCode.TermsNeeded
    if (IDENTITY_CODES.has(e.code)) return VirtualCardErrorCode.IdentityNeeded
    if (LIMIT_CODES.has(e.code)) return VirtualCardErrorCode.Limit
    if (e.status === 409) return VirtualCardErrorCode.InvalidState
    return VirtualCardErrorCode.Unavailable
  }
  return VirtualCardErrorCode.Unavailable
}
