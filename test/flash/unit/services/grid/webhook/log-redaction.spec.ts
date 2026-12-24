import { redactBodyForLog, redactUrlForLog } from "@servers/consent-log"

// consent-log's router imports the rate limiter and the consent repository, whose Redis and
// Mongo clients would keep jest from exiting. The helper under test uses neither.
jest.mock("@services/rate-limit", () => ({ consumeLimiter: jest.fn() }))
jest.mock("@services/mongoose/models/consent-log", () => ({
  ConsentLogRepository: { create: jest.fn() },
}))

const LEGAL_NAME = "Ada Q Cardholder"

describe("redactBodyForLog", () => {
  it("drops the body of the card webhook", () => {
    const body = Buffer.from('{"id":"Webhook:1","type":"TEST","data":{}}')
    expect(redactBodyForLog({ originalUrl: "/webhooks/card" }, {}, body)).toBeUndefined()
    expect(
      redactBodyForLog({ originalUrl: "/webhooks/card/" }, {}, { any: "thing" }),
    ).toBeUndefined()
    // Express strips the mount prefix from req.url inside the router; originalUrl keeps it.
    expect(
      redactBodyForLog({ originalUrl: "/webhooks/card", url: "/" }, {}, body),
    ).toBeUndefined()
  })

  it("drops the variables of a virtualCardStart operation", () => {
    const body = {
      operationName: "virtualCardStart",
      query:
        "mutation virtualCardStart($input: VirtualCardStartInput!) { virtualCardStart(input: $input) { errors { message } } }",
      variables: {
        input: { legalName: LEGAL_NAME, termsVersion: "abc", acceptTerms: true },
      },
    }
    const logged = redactBodyForLog({ originalUrl: "/graphql" }, {}, body)
    expect(JSON.stringify(logged)).not.toContain(LEGAL_NAME)
    expect(logged).toEqual({ ...body, variables: "[redacted]" })
    // The request body itself is untouched.
    expect(body.variables.input.legalName).toBe(LEGAL_NAME)
  })

  it("drops the variables of a virtualCard operation inside a batch", () => {
    const body = [
      { query: "query me { me { id } }", variables: { a: 1 } },
      {
        query: "mutation virtualCardStart($input: VirtualCardStartInput!) { x }",
        variables: { input: { legalName: LEGAL_NAME } },
      },
    ]
    const logged = redactBodyForLog({ originalUrl: "/graphql" }, {}, body)
    expect(JSON.stringify(logged)).not.toContain(LEGAL_NAME)
    expect(JSON.stringify(logged)).toContain('"a":1')
  })

  it("drops the variables of a persisted-query start that carries only a hash", () => {
    const body = {
      operationName: "VisaCardStart",
      variables: {
        input: { legalName: LEGAL_NAME, termsVersion: "abc", acceptTerms: true },
      },
      extensions: { persistedQuery: { version: 1, sha256Hash: "f".repeat(64) } },
    }
    const logged = redactBodyForLog({ originalUrl: "/graphql" }, {}, body)
    expect(JSON.stringify(logged)).not.toContain(LEGAL_NAME)
    expect(logged).toEqual({ ...body, variables: "[redacted]" })
  })

  it("drops variables holding a legal name whatever the operation is called", () => {
    const body = {
      operationName: "SomethingElse",
      variables: { nested: [{ deeper: { LegalName: LEGAL_NAME } }] },
    }
    const logged = redactBodyForLog({ originalUrl: "/graphql" }, {}, body)
    expect(JSON.stringify(logged)).not.toContain(LEGAL_NAME)
  })

  it("drops the webhook body whatever the case of the path", () => {
    expect(
      redactBodyForLog({ originalUrl: "/WEBHOOKS/Card" }, {}, { secret: "x" }),
    ).toBeUndefined()
  })

  it("returns another GraphQL body unchanged", () => {
    const body = {
      query: "query me { me { id defaultAccount { id } } }",
      variables: { first: 10 },
    }
    expect(redactBodyForLog({ originalUrl: "/graphql" }, {}, body)).toBe(body)
  })

  it("keeps the consent rule", () => {
    const body = { token: "raw-invite-token", consents: [] }
    expect(
      redactBodyForLog(
        { originalUrl: "/consent/log" },
        { locals: { consentLogIp: "1.2.3.4" } },
        body,
      ),
    ).toBe("[consent body redacted]")
    expect(redactBodyForLog({ originalUrl: "/consent/log" }, { locals: {} }, body)).toBe(
      body,
    )
  })

  describe("session tokens", () => {
    const TOKEN = "ory_st_AbC123dEf456"
    const logged = (body: unknown) =>
      redactBodyForLog({ originalUrl: "/graphql" }, {}, body)

    it("masks authToken in the variables and keeps the rest", () => {
      const body = {
        operationName: "userTotpRegistrationInitiate",
        variables: { input: { authToken: TOKEN, other: "kept" } },
      }
      expect(logged(body)).toEqual({
        operationName: "userTotpRegistrationInitiate",
        variables: { input: { authToken: "[token]", other: "kept" } },
      })
      expect(body.variables.input.authToken).toBe(TOKEN)
    })

    it.each([
      [
        "inline in the query",
        { query: `mutation { x(input: {authToken: "${TOKEN}"}) }` },
      ],
      [
        "string-typed variables",
        { variables: JSON.stringify({ input: { authToken: TOKEN } }) },
      ],
      ["a batch", [{ query: "{ a }" }, { variables: { input: { authToken: TOKEN } } }]],
      ["another key", { variables: { session: TOKEN } }],
      [
        "deep nesting",
        { a: { b: { c: { d: { e: { f: { g: { h: { i: { j: TOKEN } } } } } } } } } },
      ],
    ])("masks a token in %s", (_, body) => {
      expect(JSON.stringify(logged(body))).not.toContain(TOKEN)
    })

    it("masks a token of another shape by its key", () => {
      expect(
        JSON.stringify(logged({ variables: { authToken: "other-shape" } })),
      ).not.toContain("other-shape")
    })
  })

  it("returns bodies that are not objects unchanged", () => {
    expect(redactBodyForLog({ originalUrl: "/graphql" }, {}, undefined)).toBeUndefined()
    expect(redactBodyForLog({ originalUrl: "/graphql" }, {}, "text")).toBe("text")
  })

  it("drops string-typed variables that carry a legal name", () => {
    const body = {
      operationName: "Other",
      variables: JSON.stringify({ input: { legalName: LEGAL_NAME } }),
    }
    const logged = redactBodyForLog({ originalUrl: "/graphql" }, {}, body)
    expect(JSON.stringify(logged)).not.toContain(LEGAL_NAME)
  })

  it("drops the query string of a GraphQL GET and keeps other urls", () => {
    const query = encodeURIComponent(JSON.stringify({ input: { legalName: LEGAL_NAME } }))
    expect(redactUrlForLog(`/graphql?variables=${query}`)).toBe("/graphql")
    expect(redactUrlForLog("/graphql")).toBe("/graphql")
    expect(redactUrlForLog("/healthz?x=1")).toBe("/healthz?x=1")
  })
})
