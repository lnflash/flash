import { redactBodyForLog } from "@servers/consent-log"

// See card-load-redaction.spec.ts: neither client is used here, and both keep jest open.
jest.mock("@services/rate-limit", () => ({ consumeLimiter: jest.fn() }))
jest.mock("@services/mongoose/models/consent-log", () => ({
  ConsentLogRepository: { create: jest.fn() },
}))

const LOGIN_QUERY =
  "mutation userLogin($input: UserLoginInput!) { userLogin(input: $input) { authToken errors { message code } } }"
const log = (body: unknown, originalUrl = "/graphql") =>
  redactBodyForLog({ originalUrl }, {}, body)

describe("login code redaction", () => {
  it("masks the code of a login and keeps the rest readable", () => {
    const body = {
      operationName: "userLogin",
      query: LOGIN_QUERY,
      variables: { input: { phone: "+16505550100", code: "424242" } },
    }

    expect(log(body)).toEqual({
      ...body,
      variables: { input: { phone: "+16505550100", code: "[code]" } },
    })
    // The request body itself is untouched.
    expect(body.variables.input.code).toBe("424242")
  })

  it.each([
    ["top-level variable", { variables: { code: "424242" } }],
    ["authenticator code", { variables: { input: { totpCode: "424242" } } }],
    ["batched body", [{ variables: { input: { code: "424242" } } }]],
    ["number", { variables: { input: { code: 424242 } } }],
    ["REST login body", { phone: "+16505550100", code: "424242" }],
    ["password", { username: "someone", password: "424242" }],
    ["string-typed variables", { variables: '{"input":{"code":"424242"}}' }],
    ["string-typed variables, number", { variables: '{"input":{"code": 424242}}' }],
    ["escaped text", { payload: '{\\"code\\":\\"424242\\"}' }],
    [
      "literal in the query",
      { query: 'mutation { userLogin(input: {code: "424242"}) }' },
    ],
    ["block string", { query: 'mutation { userLogin(input: {code: """424242"""}) }' }],
  ])("masks a code in: %s", (_, body) => {
    expect(JSON.stringify(log(body))).not.toContain("424242")
  })

  it("returns a body without a code unchanged", () => {
    const body = {
      query: "query q($code: OneTimeAuthCode!) { a(code: $code) { code } }",
      variables: { input: { postalCode: "10001", amount: 5 } },
    }
    expect(log(body)).toBe(body)
  })
})
