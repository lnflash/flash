import { BasicTracerProvider, InMemorySpanExporter } from "@opentelemetry/sdk-trace-base"

import { GridApi, GridSandboxApi } from "@services/grid/api"
import { traced } from "@services/grid"
import {
  REDACTED_ATTRIBUTE,
  SpanProcessorWrapper,
  scrubSensitiveSpanAttributes,
} from "@services/tracing"

// Records the span attributes each traced Grid call would carry, using the real attribute
// rule (resolveFunctionSpanOptions), without starting real spans.
const mockSpanAttributes: Record<string, unknown>[] = []

jest.mock("@services/tracing", () => {
  const actual = jest.requireActual("@services/tracing")
  const record =
    (namespace: string, functionName: string, fn: (...args: unknown[]) => unknown) =>
    async (...args: unknown[]) => {
      mockSpanAttributes.push(
        actual.resolveFunctionSpanOptions({ namespace, functionName, functionArgs: args })
          .attributes,
      )
      return fn(...args)
    }
  return {
    ...actual,
    wrapAsyncToRunInSpan: ({
      namespace,
      fnName,
      fn,
    }: {
      namespace: string
      fnName: string
      fn: (...args: unknown[]) => unknown
    }) => record(namespace, fnName, fn),
    wrapAsyncFunctionsToRunInSpan: ({
      namespace,
      fns,
    }: {
      namespace: string
      fns: Record<string, (...args: unknown[]) => unknown>
    }) =>
      Object.fromEntries(
        Object.entries(fns).map(([name, fn]) => [name, record(namespace, name, fn)]),
      ),
  }
})

const LEGAL_NAME = "Zebulon Quartermaine"
const EMAIL = "zebulon.secret@getflash.io"

const request = {
  platformCustomerId: "acct-1",
  customerType: "INDIVIDUAL",
  fullName: LEGAL_NAME,
  email: EMAIL,
  birthDate: "1990-01-15",
  nationality: "US",
  address: {
    line1: "100 Test Street",
    city: "Miami",
    state: "FL",
    postalCode: "33101",
    country: "US",
  },
  idType: "SSN",
  identifier: "123-45-6789",
  countryOfIssuance: "US",
  agreementConsents: [],
}

describe("Grid calls in traces", () => {
  it("the customer request never becomes a span attribute", async () => {
    const createCustomer = jest.fn(async () => new Error("stub"))
    const client = { createCustomer } as unknown as GridApi & GridSandboxApi
    mockSpanAttributes.length = 0

    await traced(client).createCustomer(request, "flash-cust-acct-1")

    expect(createCustomer).toHaveBeenCalledWith(request, "flash-cust-acct-1")
    expect(mockSpanAttributes).toHaveLength(1)
    const attributes = JSON.stringify(mockSpanAttributes)
    expect(attributes).toContain("flash-cust-acct-1")
    for (const value of [LEGAL_NAME, EMAIL, "1990-01-15", "123-45-6789", "fullName"]) {
      expect(attributes).not.toContain(value)
    }
  })
})

describe("span export", () => {
  it("redacts the legal name from GraphQL variables and Grid params before export", () => {
    const exporter = new InMemorySpanExporter()
    const provider = new BasicTracerProvider()
    provider.addSpanProcessor(new SpanProcessorWrapper(exporter))
    const span = provider.getTracer("test").startSpan("graphql.execute")
    span.setAttribute("graphql.variables.input.legalName", LEGAL_NAME)
    span.setAttribute("code.function.params.fullName", LEGAL_NAME)
    span.setAttribute(
      "graphql.source",
      `mutation { virtualCardStart(input: {legalName: "${LEGAL_NAME}"}) }`,
    )
    span.setAttribute("graphql.variables.input.termsVersion", "abc")
    span.end()

    const [finished] = exporter.getFinishedSpans()
    expect(JSON.stringify(finished.attributes)).not.toContain(LEGAL_NAME)
    expect(finished.attributes["graphql.variables.input.legalName"]).toBe(
      REDACTED_ATTRIBUTE,
    )
    expect(finished.attributes["graphql.variables.input.termsVersion"]).toBe("abc")
  })

  it("redacts a GraphQL error message that echoes the legal name", () => {
    const echoed =
      'Variable "$input" got invalid value { legalName: "Ada Q Cardholder", x: 1 }'
    const attributes: Record<string, string> = {
      "graphql.error.message": echoed,
      "graphql.error.0.message": echoed,
      "graphql.error.1.message": "Not authorized",
    }
    scrubSensitiveSpanAttributes(attributes)
    expect(attributes).toEqual({
      "graphql.error.message": REDACTED_ATTRIBUTE,
      "graphql.error.0.message": REDACTED_ATTRIBUTE,
      "graphql.error.1.message": "Not authorized",
    })
  })

  it("leaves other attributes alone", () => {
    const attributes = {
      "graphql.variables.input.amountCents": 450,
      "code.function.params.cardId": "Card:1",
      "graphql.source": "query { virtualCard { step } }",
    }
    const copy = { ...attributes }
    scrubSensitiveSpanAttributes(attributes)
    expect(attributes).toEqual(copy)
  })
})
