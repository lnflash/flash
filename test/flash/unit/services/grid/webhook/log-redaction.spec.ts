import { redactBodyForLog } from "@servers/consent-log"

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

  it("returns bodies that are not objects unchanged", () => {
    expect(redactBodyForLog({ originalUrl: "/graphql" }, {}, undefined)).toBeUndefined()
    expect(redactBodyForLog({ originalUrl: "/graphql" }, {}, "text")).toBe("text")
  })
})
