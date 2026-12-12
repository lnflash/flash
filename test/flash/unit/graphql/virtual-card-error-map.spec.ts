import { mapAndParseErrorForGqlResponse, mapError } from "@graphql/error-map"
import {
  CardFrozenError,
  CardLoadBusyError,
  CardLoadCurrencyMismatchError,
  CardLoadNotAllowedError,
  CardLoadNotEnoughCashError,
  CardLoadOffError,
  CardLoadOverLimitError,
  CardLoadTooSmallError,
  GridApiError,
  GridCardExistsError,
  GridDisabledError,
  GridError,
  GridInvalidInputError,
  GridNotReadyError,
  GridTermsOutdatedError,
  GridTestOnlyError,
  GridTimeoutError,
  GridUnavailableError,
  GridUnreadableResponseError,
} from "@services/grid/errors"
import {
  CardLoadConflictError,
  CardLoadLateOutcomeError,
} from "@services/mongoose/grid-card-loads"

const gridApiError = ({
  status,
  code,
  reason = "provider detail that must never reach the client",
}: {
  status: number
  code: string
  reason?: string
}) => new GridApiError({ status, code, reason })

describe("error-map: virtual card errors", () => {
  const cases: Array<[Error, string]> = [
    [new GridDisabledError(), "VIRTUAL_CARD_DISABLED"],
    [new GridNotReadyError(), "VIRTUAL_CARD_NOT_READY"],
    [new GridTermsOutdatedError(), "VIRTUAL_CARD_TERMS_NEEDED"],
    [new GridCardExistsError(), "VIRTUAL_CARD_LIMIT"],
    [new GridTestOnlyError(), "VIRTUAL_CARD_TEST_ONLY"],
    [new GridInvalidInputError(), "VIRTUAL_CARD_INVALID_INPUT"],
    [new GridTimeoutError(), "VIRTUAL_CARD_UNAVAILABLE"],
    [new GridUnavailableError(), "VIRTUAL_CARD_UNAVAILABLE"],
    [new GridUnreadableResponseError(), "VIRTUAL_CARD_UNAVAILABLE"],
    [
      gridApiError({ status: 409, code: "CARD_NOT_IN_STATE" }),
      "VIRTUAL_CARD_INVALID_STATE",
    ],
    [
      gridApiError({ status: 422, code: "CARDHOLDER_AGREEMENT_NOT_ACCEPTED" }),
      "VIRTUAL_CARD_TERMS_NEEDED",
    ],
    [
      gridApiError({ status: 422, code: "CARDHOLDER_KYC_NOT_APPROVED" }),
      "VIRTUAL_CARD_IDENTITY_NEEDED",
    ],
    [
      gridApiError({ status: 422, code: "CARDHOLDER_INFO_MISSING" }),
      "VIRTUAL_CARD_IDENTITY_NEEDED",
    ],
    [gridApiError({ status: 422, code: "CARD_LIMIT_REACHED" }), "VIRTUAL_CARD_LIMIT"],
    [gridApiError({ status: 422, code: "CARDHOLDER_HOLDS_CARD" }), "VIRTUAL_CARD_LIMIT"],
    [gridApiError({ status: 500, code: "INTERNAL" }), "VIRTUAL_CARD_UNAVAILABLE"],
    [new CardLoadOffError("off"), "VIRTUAL_CARD_LOAD_OFF"],
    [new CardLoadNotAllowedError("not allowed"), "VIRTUAL_CARD_LOAD_NOT_ALLOWED"],
    [new CardLoadTooSmallError("too small"), "VIRTUAL_CARD_LOAD_TOO_SMALL"],
    [new CardLoadOverLimitError("over", 100), "VIRTUAL_CARD_LOAD_OVER_LIMIT"],
    [new CardLoadNotEnoughCashError("no cash"), "VIRTUAL_CARD_LOAD_NOT_ENOUGH_CASH"],
    [new CardFrozenError("frozen"), "VIRTUAL_CARD_FROZEN"],
    [new CardLoadBusyError("busy"), "VIRTUAL_CARD_LOAD_BUSY"],
    [new CardLoadCurrencyMismatchError("mismatch"), "VIRTUAL_CARD_UNAVAILABLE"],
    [new CardLoadConflictError("conflict"), "VIRTUAL_CARD_UNAVAILABLE"],
    [new CardLoadLateOutcomeError("late outcome"), "VIRTUAL_CARD_UNAVAILABLE"],
    [new GridError("base class only"), "VIRTUAL_CARD_UNAVAILABLE"],
  ]

  it.each(cases)("maps %p to %s", (input, expectedCode) => {
    const result = mapError(input)

    expect(result.extensions.code).toBe(expectedCode)
    expect(result.message).toBeTruthy()
  })

  it.each(cases)("parses %p into payload error code %s", (input, expectedCode) => {
    const result = mapAndParseErrorForGqlResponse(input)

    expect(result.code).toBe(expectedCode)
    expect(result.message).toBeTruthy()
  })

  it.each(cases)(
    "never names a provider or repeats the provider message for %p",
    (input, expectedCode) => {
      const result = mapAndParseErrorForGqlResponse(input)

      expect(result.code).toBe(expectedCode)
      expect(result.message).not.toMatch(/grid|lightspark|bridge/i)
      expect(result.message).not.toContain("provider detail that must never reach")
    },
  )

  it("maps the base class after every subclass", () => {
    // If the base case ran first, this would come out as the base message
    // instead of the disabled one.
    const result = mapError(new GridDisabledError("disabled"))

    expect(result.extensions.code).toBe("VIRTUAL_CARD_DISABLED")
    expect(result.message).toBe("The card is not available on this account")
  })

  it.each([
    new CardLoadConflictError("conflict"),
    new CardLoadLateOutcomeError("late outcome"),
  ])("never puts a load store class name in the client message for %p", (input) => {
    const result = mapAndParseErrorForGqlResponse(input)

    expect(result.code).toBe("VIRTUAL_CARD_UNAVAILABLE")
    expect(result.message).not.toContain(input.name)
    expect(result.message).not.toMatch(/compile/i)
  })

  it("never forwards the base class message", () => {
    const result = mapError(new GridError("base class only"))

    expect(result.message).not.toContain("base class only")
  })

  it("does not put the provider status or code in the client message", () => {
    const result = mapError(gridApiError({ status: 500, code: "INTERNAL_SECRET" }))

    expect(result.extensions.code).toBe("VIRTUAL_CARD_UNAVAILABLE")
    expect(result.message).not.toContain("500")
    expect(result.message).not.toContain("INTERNAL_SECRET")
  })
})
