import { SimpleSpanProcessor } from "@opentelemetry/sdk-trace-base"

import {
  REDACTED_ATTRIBUTE,
  SpanProcessorWrapper,
  scrubSensitiveSpanAttributes,
} from "@services/tracing"

const scrub = (attributes: Record<string, string | number | boolean>) => {
  scrubSensitiveSpanAttributes(attributes)
  return attributes
}

describe("login codes in traces", () => {
  it.each([
    "graphql.variables.input.code",
    "graphql.variables.code",
    "graphql.variables.input.totpCode",
    "code.function.params.code",
    "code.function.params.totpCode",
    "code.function.params.password",
    "code.function.params.authToken",
  ])("redacts %s", (key) => {
    expect(scrub({ [key]: "424242" })).toEqual({ [key]: REDACTED_ATTRIBUTE })
  })

  it("redacts a query text or an error message that quotes a code", () => {
    const source = 'mutation { userLogin(input: { code: "424242" }) { authToken } }'
    const message = 'Variable "$input" got invalid value { phone: "1", code: "424242" }'
    expect(scrub({ "graphql.source": source, "graphql.error.message": message })).toEqual(
      {
        "graphql.source": REDACTED_ATTRIBUTE,
        "graphql.error.message": REDACTED_ATTRIBUTE,
      },
    )
  })

  const echoed =
    'Variable "$input" got invalid value { phone: "1", code: "424242", extra: 1 }; Field "extra" is not defined.'

  it.each([
    ["graphql.error.0.message", echoed],
    ["graphql.error.original.message", echoed],
    ["graphql.data.error.0.message", echoed],
    ["error.message", JSON.stringify([{ message: echoed }])],
    ["error.0.message", JSON.stringify([{ message: echoed }])],
    ["exception.message", JSON.stringify([{ message: echoed }])],
    ["exception.stacktrace", `GraphQLError: ${echoed}\n    at somewhere`],
  ])("redacts an echoed code in %s", (key, value) => {
    expect(scrub({ [key]: value })).toEqual({ [key]: REDACTED_ATTRIBUTE })
  })

  it("scrubs the exception event of a span too", () => {
    const parent = jest
      .spyOn(SimpleSpanProcessor.prototype, "onEnd")
      .mockImplementation(() => undefined)
    const attributes = { "exception.message": echoed }
    const span = { attributes: {}, events: [{ name: "exception", attributes }] }

    new SpanProcessorWrapper({} as never).onEnd(span as never)

    expect(attributes).toEqual({ "exception.message": REDACTED_ATTRIBUTE })
    expect(parent).toHaveBeenCalledWith(span)
    parent.mockRestore()
  })

  it("keeps error codes, flags and queries without a literal", () => {
    const attributes = {
      "error.code": "INVALID_INPUT",
      "graphql.error.code": "INVALID_INPUT",
      "error.message": '[{"message":"Not enough balance","extensions":{"code":"LOW"}}]',
      "graphql.error.message": "Provider answered with code: 12",
      "graphql.variables.input.postalCode": "10001",
      "code.function": "loginWithPhoneToken",
      "code.function.params.code.null": false,
      "graphql.source": "mutation m($code: OneTimeAuthCode!) { a(code: $code) { ok } }",
    }
    expect(scrub({ ...attributes })).toEqual(attributes)
  })
})
