import { redactBodyForLog } from "@servers/consent-log"

// consent-log's router imports the rate limiter and the consent repository, whose Redis and
// Mongo clients would keep jest from exiting. The helper under test uses neither.
jest.mock("@services/rate-limit", () => ({ consumeLimiter: jest.fn() }))
jest.mock("@services/mongoose/models/consent-log", () => ({
  ConsentLogRepository: { create: jest.fn() },
}))

const LOAD_QUERY =
  "mutation VisaCardLoad($input: VirtualCardLoadInput!) { virtualCardLoad(input: $input) { errors { code } } }"

describe("card load redaction", () => {
  it("drops the variables of the load mutation body", () => {
    const body = {
      operationName: "VisaCardLoad",
      query: LOAD_QUERY,
      variables: { input: { amountCents: 2500, clientKey: "redaction-test-value" } },
    }

    const logged = redactBodyForLog({ originalUrl: "/graphql" }, {}, body)

    expect(logged).toEqual({ ...body, variables: "[redacted]" })
    expect(JSON.stringify(logged)).not.toContain("redaction-test-value")
    // The request body itself is untouched.
    expect(body.variables.input.clientKey).toBe("redaction-test-value")
  })
})
