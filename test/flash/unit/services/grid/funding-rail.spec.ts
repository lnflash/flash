jest.mock("@services/alerts", () => ({ alertBridge: jest.fn() }))

type MockLoadConfig = {
  rail: "none" | "sandbox"
  sandboxFailAmountCents: number
  enabled: boolean
}
let mockConfig: { enabled: boolean; sandboxTools: boolean; load: MockLoadConfig }
let mockTools: unknown

jest.mock("@config", () => ({
  ...jest.requireActual("@config"),
  get GridConfig() {
    return mockConfig
  },
}))

jest.mock("@services/grid", () => ({
  ...jest.requireActual("@services/grid"),
  gridSandboxTools: () => mockTools,
}))

import { GridSandboxApi } from "@services/grid/api"
import { GridHttpClient, GridLogger } from "@services/grid/client"
import {
  GridApiError,
  GridError,
  GridTimeoutError,
  GridUnavailableError,
  GridUnreadableResponseError,
} from "@services/grid/errors"
import { cardFundingRail, RailCreditArgs } from "@services/grid/funding-rail"
import { createSandboxRail } from "@services/grid/sandbox-rail"
import {
  GridCreateCustomerRequest,
  GridInternalAccount,
  GridPage,
} from "@services/grid/types"

import { createFakeGrid, FakeGrid } from "./fake-grid"

const now = (): Date => new Date("2026-12-11T00:00:00.000Z")

const LOAD_ID = "0193abcd-1111-2222-3333-444455556666"
const KEY = `flash-load-${LOAD_ID}`

const consent = (type: string) => ({
  type,
  termsVersion: "V1",
  acceptedAt: "2026-12-11T04:56:11Z",
  ipAddress: "203.0.113.77",
  acceptanceMethod: "CLICK_TO_ACCEPT" as const,
})

const request = {
  platformCustomerId: "flash-account-0001",
  customerType: "INDIVIDUAL",
  fullName: "Test Holder",
  email: "holder@test.invalid",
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
  agreementConsents: [
    consent("LIGHTSPARK_END_USER_TERMS"),
    consent("LIGHTSPARK_E_SIGN_CONSENT"),
    consent("LIGHTSPARK_PRIVACY_POLICY"),
  ],
} as GridCreateCustomerRequest

const expectOk = <T>(value: T | GridError): T => {
  if (value instanceof Error) throw value
  return value
}

const usdOf = (page: GridPage<GridInternalAccount>): GridInternalAccount => {
  const account = page.data.find((row) => row.balance.currency.code === "USD")
  if (account === undefined) throw new Error("no USD account")
  return account
}

const setupFake = async (): Promise<{
  fake: FakeGrid
  usdId: string
  balance: () => Promise<number>
}> => {
  const fake = createFakeGrid({ now })
  const customer = expectOk(await fake.createCustomer(request, "customer-key"))
  const usd = usdOf(
    expectOk(await fake.listInternalAccounts({ customerId: customer.id })),
  )
  const balance = async () =>
    usdOf(expectOk(await fake.listInternalAccounts({ customerId: customer.id }))).balance
      .amount
  return { fake, usdId: usd.id, balance }
}

const argsFor = (dollarAccountId: string, amountCents = 300): RailCreditArgs => ({
  loadId: LOAD_ID,
  key: KEY,
  dollarAccountId,
  amountCents,
})

const answering = (
  answer: unknown,
): Pick<GridSandboxApi, "fundInternalAccount"> & {
  fundInternalAccount: jest.Mock
} => ({
  fundInternalAccount: jest.fn(async () => answer as GridInternalAccount | GridError),
})

type Answer = { status: number; text?: string }

const httpSetup = (answers: Answer[]) => {
  const fetched: { url: string; init: RequestInit }[] = []
  const logged: unknown[] = []
  const alerts: unknown[] = []
  const queue = [...answers]
  const fetchFn = jest.fn(async (url: string | URL | Request, init?: RequestInit) => {
    fetched.push({ url: String(url), init: init ?? {} })
    const next = queue.shift()
    if (!next) throw new Error("no answer queued")
    return new Response(next.text ?? "", {
      status: next.status,
      headers: { "content-type": "application/json" },
    })
  })
  const logger: GridLogger = { info: (obj, msg) => logged.push([obj, msg]) }
  const client = new GridHttpClient(
    {
      baseUrl: "https://grid.test/api/2025-10-13",
      clientId: "test-client-id",
      clientSecret: "test-secret-value",
      timeoutMs: 50,
    },
    {
      fetch: fetchFn as unknown as typeof fetch,
      sleep: async () => undefined,
      logger,
      alert: (a) => alerts.push(a),
    },
  )
  return { client, fetched, logged, alerts }
}

const ACCOUNT_JSON = JSON.stringify({ id: "InternalAccount:3" })

describe("cardFundingRail", () => {
  const load = (over: Partial<MockLoadConfig> = {}): MockLoadConfig => ({
    enabled: true,
    rail: "sandbox",
    sandboxFailAmountCents: 0,
    ...over,
  })

  beforeEach(() => {
    mockConfig = { enabled: true, sandboxTools: true, load: load() }
    mockTools = answering({ id: "InternalAccount:3" })
  })

  it("is undefined when the card is off", () => {
    mockConfig.enabled = false
    expect(cardFundingRail()).toBeUndefined()
  })

  it("is undefined when the rail is none", () => {
    mockConfig.load = load({ rail: "none" })
    expect(cardFundingRail()).toBeUndefined()
  })

  it("is undefined for the sandbox rail without sandbox tools", () => {
    mockTools = undefined
    expect(cardFundingRail()).toBeUndefined()
  })

  it("is the sandbox rail when the rail is sandbox and the tools exist", () => {
    const rail = cardFundingRail()
    expect(rail?.name).toBe("sandbox")
    expect(rail?.repeatSafe).toBe(false)
  })

  it("still returns the rail when loading is switched off", () => {
    mockConfig.load = load({ enabled: false })
    expect(cardFundingRail()?.name).toBe("sandbox")
  })

  it("passes the configured fail amount to the rail", async () => {
    mockConfig.load = load({ sandboxFailAmountCents: 300 })
    const rail = cardFundingRail()
    expect(await rail?.credit(argsFor("InternalAccount:3", 300))).toEqual({
      kind: "rejected",
      code: "SANDBOX_SIMULATED",
    })
    expect(
      (mockTools as { fundInternalAccount: jest.Mock }).fundInternalAccount,
    ).not.toHaveBeenCalled()
  })
})

describe("sandbox rail against the fake provider", () => {
  it("credits the card's dollar account once, with the key and the description", async () => {
    const { fake, usdId, balance } = await setupFake()
    const rail = createSandboxRail({ tools: fake, failAmountCents: 0 })
    expect(await rail.credit(argsFor(usdId, 300))).toEqual({ kind: "credited" })
    expect(await balance()).toBe(300)
    expect(fake.funds).toEqual([{ key: KEY, description: "flash-load-0193abcd" }])
  })

  it("maps a 400 to rejected and credits nothing", async () => {
    const { fake, usdId, balance } = await setupFake()
    fake.failNextFund("rejected")
    const rail = createSandboxRail({ tools: fake, failAmountCents: 0 })
    expect(await rail.credit(argsFor(usdId))).toEqual({
      kind: "rejected",
      code: "INVALID_INPUT",
      status: 400,
    })
    expect(await balance()).toBe(0)
  })

  it("maps a timeout after crediting to unknown", async () => {
    const { fake, usdId, balance } = await setupFake()
    fake.failNextFund("timeoutAfterCredit")
    const rail = createSandboxRail({ tools: fake, failAmountCents: 0 })
    expect(await rail.credit(argsFor(usdId))).toEqual({
      kind: "unknown",
      code: "TIMEOUT",
    })
    expect(await balance()).toBe(300)
  })

  it("maps a 500 to unknown", async () => {
    const { fake, usdId, balance } = await setupFake()
    fake.failNextFund("server")
    const rail = createSandboxRail({ tools: fake, failAmountCents: 0 })
    expect(await rail.credit(argsFor(usdId))).toEqual({
      kind: "unknown",
      code: "HTTP_500",
    })
    expect(await balance()).toBe(0)
  })

  it("maps a 409 after crediting to unknown, never rejected", async () => {
    const { fake, usdId, balance } = await setupFake()
    fake.failNextFund("conflict")
    const rail = createSandboxRail({ tools: fake, failAmountCents: 0 })
    expect(await rail.credit(argsFor(usdId))).toEqual({
      kind: "unknown",
      code: "HTTP_409",
    })
    expect(await balance()).toBe(300)
  })

  it("answers the fail amount with rejected and calls nothing", async () => {
    const { fake, usdId, balance } = await setupFake()
    const rail = createSandboxRail({ tools: fake, failAmountCents: 300 })
    expect(await rail.credit(argsFor(usdId, 300))).toEqual({
      kind: "rejected",
      code: "SANDBOX_SIMULATED",
    })
    expect(fake.funds).toHaveLength(0)
    expect(fake.calls).toHaveLength(2)
    expect(await balance()).toBe(0)
    expect(await rail.credit(argsFor(usdId, 301))).toEqual({ kind: "credited" })
  })

  it("check answers unknown and calls nothing", async () => {
    const { fake, usdId } = await setupFake()
    const rail = createSandboxRail({ tools: fake, failAmountCents: 0 })
    const before = fake.calls.length
    expect(await rail.check({ ...argsFor(usdId), since: now() })).toEqual({
      kind: "unknown",
      code: "NO_CHECK",
    })
    expect(fake.calls).toHaveLength(before)
  })
})

describe("sandbox rail outcome mapping", () => {
  const api = (status: number, code = "SOME_CODE") =>
    new GridApiError({ status, code, reason: "" })

  it.each([
    [400, "INVALID_INPUT", { kind: "rejected", code: "INVALID_INPUT", status: 400 }],
    [401, "UNAUTHORIZED", { kind: "rejected", code: "UNAUTHORIZED", status: 401 }],
    [403, "FORBIDDEN", { kind: "rejected", code: "FORBIDDEN", status: 403 }],
    [404, "NOT_FOUND", { kind: "rejected", code: "NOT_FOUND", status: 404 }],
    [404, "UNKNOWN", { kind: "rejected", code: "HTTP_404", status: 404 }],
    [409, "CONFLICT", { kind: "unknown", code: "HTTP_409" }],
    [429, "RATE_LIMITED", { kind: "unknown", code: "HTTP_429" }],
    [500, "INTERNAL", { kind: "unknown", code: "HTTP_500" }],
    [502, "UNKNOWN", { kind: "unknown", code: "HTTP_502" }],
    [503, "UNKNOWN", { kind: "unknown", code: "HTTP_503" }],
    [422, "UNPROCESSABLE", { kind: "unknown", code: "HTTP_422" }],
  ])("a %i %s answer is %j", async (status, code, outcome) => {
    const rail = createSandboxRail({
      tools: answering(api(status, code)),
      failAmountCents: 0,
    })
    expect(await rail.credit(argsFor("IA:1"))).toEqual(outcome)
  })

  it.each([
    ["a timeout", new GridTimeoutError("t"), { kind: "unknown", code: "TIMEOUT" }],
    [
      "no connection",
      new GridUnavailableError("u"),
      { kind: "unknown", code: "UNAVAILABLE" },
    ],
    [
      "an unreadable 2xx body",
      new GridUnreadableResponseError("r", 200),
      { kind: "credited" },
    ],
    [
      "an unreadable 201 body",
      new GridUnreadableResponseError("r", 201),
      { kind: "credited" },
    ],
    [
      "an unreadable non-2xx body",
      new GridUnreadableResponseError("r", 502),
      { kind: "unknown", code: "UNREADABLE" },
    ],
    [
      "an unreadable body without a status",
      new GridUnreadableResponseError("r"),
      { kind: "unknown", code: "UNREADABLE" },
    ],
    ["any other error", new Error("other"), { kind: "unknown", code: "ERROR" }],
  ])("%s maps to its outcome", async (_label, answer, outcome) => {
    const rail = createSandboxRail({ tools: answering(answer), failAmountCents: 0 })
    expect(await rail.credit(argsFor("IA:1"))).toEqual(outcome)
  })

  it("a thrown error is unknown", async () => {
    const rail = createSandboxRail({
      tools: {
        fundInternalAccount: async () => {
          throw new Error("boom")
        },
      },
      failAmountCents: 0,
    })
    expect(await rail.credit(argsFor("IA:1"))).toEqual({ kind: "unknown", code: "ERROR" })
  })

  it("asks the client for one attempt with the description", async () => {
    const tools = answering({ id: "IA:1" })
    const rail = createSandboxRail({ tools, failAmountCents: 0 })
    await rail.credit(argsFor("IA:1", 250))
    expect(tools.fundInternalAccount).toHaveBeenCalledTimes(1)
    expect(tools.fundInternalAccount).toHaveBeenCalledWith("IA:1", 250, KEY, {
      description: "flash-load-0193abcd",
      retry: "never",
    })
  })
})

describe("the fund call over HTTP", () => {
  it('makes exactly one attempt on a 500 with retry "never", and the rail says unknown', async () => {
    const { client, fetched } = httpSetup([
      { status: 500, text: "{}" },
      { status: 200, text: ACCOUNT_JSON },
    ])
    const rail = createSandboxRail({ tools: client, failAmountCents: 0 })
    expect(await rail.credit(argsFor("IA:3"))).toEqual({
      kind: "unknown",
      code: "HTTP_500",
    })
    expect(fetched).toHaveLength(1)
  })

  it("the test tool's fund (three arguments) still retries", async () => {
    const { client, fetched } = httpSetup([
      { status: 500, text: "{}" },
      { status: 503, text: "{}" },
      { status: 200, text: ACCOUNT_JSON },
    ])
    const result = await client.fundInternalAccount("IA:3", 5000, "flash-fund-k")
    expect(result).toEqual({ id: "InternalAccount:3" })
    expect(fetched).toHaveLength(3)
    expect(JSON.parse(String(fetched[0].init.body))).toEqual({ amount: 5000 })
  })

  it("sends the description in the body only when given", async () => {
    const { client, fetched } = httpSetup([{ status: 200, text: ACCOUNT_JSON }])
    const rail = createSandboxRail({ tools: client, failAmountCents: 0 })
    expect(await rail.credit(argsFor("IA:3", 300))).toEqual({ kind: "credited" })
    expect(JSON.parse(String(fetched[0].init.body))).toEqual({
      amount: 300,
      description: "flash-load-0193abcd",
    })
    expect((fetched[0].init.headers as Record<string, string>)["Idempotency-Key"]).toBe(
      KEY,
    )
  })

  it("an unreadable 2xx body is credited", async () => {
    const { client, fetched } = httpSetup([{ status: 200, text: "not json" }])
    const rail = createSandboxRail({ tools: client, failAmountCents: 0 })
    expect(await rail.credit(argsFor("IA:3"))).toEqual({ kind: "credited" })
    expect(fetched).toHaveLength(1)
  })

  it("no log line or alert holds the key", async () => {
    const { client, logged, alerts } = httpSetup([
      { status: 200, text: ACCOUNT_JSON },
      { status: 500, text: "{}" },
      { status: 409, text: '{"code":"CONFLICT"}' },
    ])
    const rail = createSandboxRail({ tools: client, failAmountCents: 0 })
    await rail.credit(argsFor("IA:3"))
    await rail.credit(argsFor("IA:3"))
    await rail.credit(argsFor("IA:3"))
    expect(logged).toHaveLength(3)
    const text = JSON.stringify([logged, alerts])
    expect(text).not.toContain(KEY)
    expect(text).not.toContain(LOAD_ID)
    expect(text).not.toContain("flash-load-")
  })
})
