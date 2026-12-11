import { readFileSync } from "fs"
import path from "path"

jest.mock("@services/alerts", () => ({ alertBridge: jest.fn() }))

import { GridHttpClient, GridLogger } from "@services/grid/client"
import { GridApiError, GridTimeoutError } from "@services/grid/errors"
import {
  GridAddress,
  GridAgreement,
  GridAgreementList,
  GridCard,
  GridCardCapabilities,
  GridCardTransaction,
  GridConsent,
  GridCreateCustomerRequest,
  GridCurrency,
  GridCustomer,
  GridEndUserTermsConsent,
  GridErrorBody,
  GridInternalAccount,
  GridMerchant,
  GridMoney,
  GridPage,
  GridSimulateResult,
} from "@services/grid/types"

const fixture = (name: string): unknown =>
  JSON.parse(readFileSync(path.join(__dirname, "fixtures", name), "utf8"))

const SECRET = "test-secret-value-9f8e7d"
const CLIENT_ID = "test-client-id"
const AUTH = `Basic ${Buffer.from(`${CLIENT_ID}:${SECRET}`).toString("base64")}`
const PAN_URL = "data:text/html,4111111111111111-reveal-page"
const config = {
  baseUrl: "https://grid.test/api/2025-10-13",
  clientId: CLIENT_ID,
  clientSecret: SECRET,
  timeoutMs: 50,
}

const customerRequest: GridCreateCustomerRequest = {
  platformCustomerId: "flash-account-0001",
  customerType: "INDIVIDUAL",
  fullName: "Ada Q Cardholder",
  email: "card-holder-7c1@getflash.io",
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
    {
      type: "LIGHTSPARK_END_USER_TERMS",
      termsVersion: "V1",
      acceptedAt: "2026-12-11T04:56:11Z",
      ipAddress: "203.0.113.77",
      acceptanceMethod: "CLICK_TO_ACCEPT",
    },
  ],
}

type Answer = { status: number; body?: unknown; headers?: Record<string, string> }
type Call = { url: string; init: RequestInit }

const json = ({ status, body, headers }: Answer) =>
  new Response(body === undefined ? "" : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  })

const setup = (answers: Answer[]) => {
  const calls: Call[] = []
  const logged: unknown[] = []
  const alerts: unknown[] = []
  const slept: number[] = []
  const queue = [...answers]
  const fetchFn = jest.fn(async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} })
    const next = queue.shift()
    if (!next) throw new Error("no answer queued")
    return json(next)
  })
  const logger: GridLogger = {
    info: (obj, msg) => logged.push([obj, msg]),
  }
  const client = new GridHttpClient(config, {
    fetch: fetchFn as unknown as typeof fetch,
    sleep: async (ms) => {
      slept.push(ms)
    },
    logger,
    alert: (a) => alerts.push(a),
  })
  return { client, calls, logged, alerts, slept }
}

const header = (call: Call, name: string): string | undefined =>
  (call.init.headers as Record<string, string>)[name]

describe("GridHttpClient", () => {
  it("sends HTTP Basic auth from the client id and secret", async () => {
    const { client, calls } = setup([{ status: 200, body: fixture("card.json") }])
    await client.getCard("Card:00000000-0000-0000-0000-000000000001")
    expect(header(calls[0], "Authorization")).toBe(AUTH)
    expect(calls[0].url).toBe(
      "https://grid.test/api/2025-10-13/cards/Card:00000000-0000-0000-0000-000000000001",
    )
  })

  it("sends Idempotency-Key only when a key is given", async () => {
    const { client, calls } = setup([
      { status: 201, body: fixture("customer.json") },
      { status: 200, body: fixture("card.json") },
    ])
    await client.createCustomer(customerRequest, "flash-cust-acc1")
    await client.getCard("Card:1")
    expect(header(calls[0], "Idempotency-Key")).toBe("flash-cust-acc1")
    expect(header(calls[1], "Idempotency-Key")).toBeUndefined()
  })

  it("retries a GET on 503 and then succeeds", async () => {
    const { client, calls, slept } = setup([
      { status: 503, body: { code: "UNAVAILABLE", reason: "x" } },
      { status: 200, body: fixture("card.json") },
    ])
    const result = await client.getCard("Card:1")
    expect(result).toEqual(fixture("card.json"))
    expect(calls).toHaveLength(2)
    expect(slept).toEqual([250])
  })

  it("gives up on a GET after two retries", async () => {
    const down = { status: 503, body: { code: "UNAVAILABLE", reason: "x" } }
    const { client, calls, slept, alerts } = setup([down, down, down])
    const result = await client.getCard("Card:1")
    expect(result).toBeInstanceOf(GridApiError)
    expect(calls).toHaveLength(3)
    expect(slept).toEqual([250, 1000])
    expect(alerts).toHaveLength(1)
  })

  it("retries a POST that carries an Idempotency-Key", async () => {
    const { client, calls } = setup([
      { status: 502 },
      { status: 201, body: fixture("card.json") },
    ])
    const result = await client.createCard(
      { customerId: "Customer:1", fundingSource: "InternalAccount:3" },
      "flash-card-acc1-1",
    )
    expect(result).toEqual(fixture("card.json"))
    expect(calls).toHaveLength(2)
    expect(header(calls[1], "Idempotency-Key")).toBe("flash-card-acc1-1")
  })

  it("does not retry a POST without a key, a PATCH or a sandbox simulate", async () => {
    const down = { status: 503, body: { code: "UNAVAILABLE", reason: "x" } }
    const { client, calls } = setup([down, down, down])
    expect(await client.revealCard("Card:1")).toBeInstanceOf(GridApiError)
    expect(
      await client.updateCardStatus("Card:1", {
        status: "FROZEN",
        substatus: "END_USER_REQUEST",
        reason: "Cardholder request",
      }),
    ).toBeInstanceOf(GridApiError)
    expect(
      await client.simulateAuthorization("Card:1", {
        amountCents: 450,
        descriptor: "Blue Mountain Coffee",
        mcc: "5814",
      }),
    ).toBeInstanceOf(GridApiError)
    expect(calls).toHaveLength(3)
  })

  it("honours Retry-After on 429, capped at 5 seconds", async () => {
    const { client, slept } = setup([
      {
        status: 429,
        body: { code: "RATE_LIMITED", reason: "x" },
        headers: { "retry-after": "2" },
      },
      {
        status: 429,
        body: { code: "RATE_LIMITED", reason: "x" },
        headers: { "retry-after": "30" },
      },
      { status: 200, body: fixture("card.json") },
    ])
    expect(await client.getCard("Card:1")).toEqual(fixture("card.json"))
    expect(slept).toEqual([2000, 5000])
  })

  it("parses error-400.json into a GridApiError without the reason in its message", async () => {
    const body = fixture("error-400.json") as GridErrorBody
    const { client, calls } = setup([{ status: 400, body }])
    const result = await client.createCustomer(customerRequest, "flash-cust-acc1")
    expect(result).toBeInstanceOf(GridApiError)
    const err = result as GridApiError
    expect(err.status).toBe(400)
    expect(err.code).toBe("INVALID_INPUT")
    expect(err.reason).toBe(body.reason)
    expect(err.message).not.toContain(body.reason)
    expect(calls).toHaveLength(1)
  })

  it("times out a call that never answers", async () => {
    const slept: number[] = []
    const alerts: unknown[] = []
    const hang = jest.fn(
      (_url: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            const e = new Error("aborted")
            e.name = "AbortError"
            reject(e)
          })
        }),
    )
    const client = new GridHttpClient(config, {
      fetch: hang as unknown as typeof fetch,
      sleep: async (ms) => {
        slept.push(ms)
      },
      logger: { info: () => undefined },
      alert: (a) => alerts.push(a),
    })
    const result = await client.getCard("Card:1")
    expect(result).toBeInstanceOf(GridTimeoutError)
    expect(hang).toHaveBeenCalledTimes(3)
    expect(alerts).toHaveLength(1)
  })

  it("sends the simulate body Grid expects and accepts 202", async () => {
    const { client, calls } = setup([{ status: 202, body: fixture("simulate.json") }])
    const result = await client.simulateAuthorization("Card:1", {
      amountCents: 450,
      descriptor: "Blue Mountain Coffee003",
      mcc: "5814",
    })
    expect(result).toEqual(fixture("simulate.json"))
    expect(JSON.parse(String(calls[0].init.body))).toEqual({
      amount: 450,
      currency: { code: "USD" },
      merchant: { descriptor: "Blue Mountain Coffee003", mcc: "5814", country: "US" },
    })
  })

  it("looks a customer up by platformCustomerId and refuses a page without data", async () => {
    const customer = fixture("customer.json")
    const { client, calls } = setup([
      { status: 200, body: { data: [customer], hasMore: false, totalCount: 1 } },
      { status: 200, body: { hasMore: false } },
    ])
    expect(await client.listCustomersByPlatformId("acct:1")).toEqual({
      data: [customer],
      hasMore: false,
      totalCount: 1,
    })
    const url = new URL(calls[0].url)
    expect(calls[0].init.method).toBe("GET")
    expect(url.pathname.endsWith("/customers")).toBe(true)
    expect(url.searchParams.get("platformCustomerId")).toBe("acct:1")
    const unreadable = await client.listCustomersByPlatformId("acct:1")
    expect(unreadable).toBeInstanceOf(Error)
    expect((unreadable as Error).name).toBe("GridUnreadableResponseError")
  })

  it("each method returns the fixture's shape", async () => {
    const agreements = fixture("agreements.json") as GridAgreementList
    const accounts = fixture("internal-accounts.json") as GridPage<GridInternalAccount>
    const reveal = { panEmbedUrl: PAN_URL, expiresAt: "2026-12-11T05:00:00Z" }
    const kyc = { kycUrl: "https://kyc.test/link", expiresAt: "2026-12-11T05:00:00Z" }
    const { client, calls } = setup([
      { status: 200, body: agreements },
      { status: 201, body: fixture("customer.json") },
      { status: 200, body: fixture("customer.json") },
      { status: 201, body: kyc },
      { status: 200, body: accounts },
      { status: 201, body: fixture("card.json") },
      { status: 200, body: fixture("card.json") },
      { status: 200, body: fixture("card-frozen.json") },
      { status: 200, body: reveal },
      { status: 200, body: fixture("transactions.json") },
      { status: 200, body: fixture("fund.json") },
      { status: 202, body: fixture("simulate.json") },
    ])
    expect(await client.getAgreements()).toEqual(agreements.data)
    expect(await client.createCustomer(customerRequest, "k1")).toEqual(
      fixture("customer.json"),
    )
    expect(await client.getCustomer("Customer:1")).toEqual(fixture("customer.json"))
    expect(await client.createKycLink("Customer:1")).toEqual(kyc)
    const page = await client.listInternalAccounts({ customerId: "Customer:1" })
    expect(page).toEqual(accounts)
    expect((page as GridPage<GridInternalAccount>).data).toHaveLength(4)
    expect(
      await client.createCard(
        { customerId: "Customer:1", fundingSource: "InternalAccount:3" },
        "k2",
      ),
    ).toEqual(fixture("card.json"))
    expect(await client.getCard("Card:1")).toEqual(fixture("card.json"))
    expect(
      await client.updateCardStatus("Card:1", {
        status: "FROZEN",
        substatus: "END_USER_REQUEST",
        reason: "Cardholder request",
      }),
    ).toEqual(fixture("card-frozen.json"))
    expect(await client.revealCard("Card:1")).toEqual(reveal)
    expect(await client.listCardTransactions({ cardId: "Card:1", limit: 10 })).toEqual(
      fixture("transactions.json"),
    )
    expect(await client.fundInternalAccount("InternalAccount:3", 5000, "k3")).toEqual(
      fixture("fund.json"),
    )
    expect(
      await client.simulateAuthorization("Card:1", {
        amountCents: 450,
        descriptor: "Blue Mountain Coffee",
        mcc: "5814",
      }),
    ).toEqual(fixture("simulate.json"))
    expect(
      calls.map(
        (c) => `${c.init.method} ${new URL(c.url).pathname}${new URL(c.url).search}`,
      ),
    ).toEqual([
      "GET /api/2025-10-13/customers/agreements",
      "POST /api/2025-10-13/customers",
      "GET /api/2025-10-13/customers/Customer:1",
      "POST /api/2025-10-13/customers/Customer:1/kyc-link",
      "GET /api/2025-10-13/customers/internal-accounts?customerId=Customer%3A1",
      "POST /api/2025-10-13/cards",
      "GET /api/2025-10-13/cards/Card:1",
      "PATCH /api/2025-10-13/cards/Card:1",
      "POST /api/2025-10-13/cards/Card:1/reveal",
      "GET /api/2025-10-13/transactions?cardId=Card%3A1&limit=10&sortOrder=desc",
      "POST /api/2025-10-13/sandbox/internal-accounts/InternalAccount:3/fund",
      "POST /api/2025-10-13/sandbox/cards/Card:1/simulate/authorization",
    ])
  })

  it("nothing secret reaches the log", async () => {
    const reveal = { panEmbedUrl: PAN_URL, expiresAt: "2026-12-11T05:00:00Z" }
    const { client, logged, alerts } = setup([
      { status: 200, body: fixture("agreements.json") },
      { status: 201, body: fixture("customer.json") },
      {
        status: 400,
        body: { code: "INVALID_INPUT", reason: `bad ${customerRequest.email}` },
      },
      { status: 200, body: fixture("customer.json") },
      { status: 201, body: { kycUrl: "https://kyc.test/link" } },
      { status: 200, body: fixture("internal-accounts.json") },
      { status: 201, body: fixture("card.json") },
      { status: 200, body: fixture("card.json") },
      { status: 200, body: fixture("card-frozen.json") },
      { status: 200, body: reveal },
      { status: 200, body: fixture("transactions.json") },
      { status: 200, body: fixture("fund.json") },
      { status: 202, body: fixture("simulate.json") },
      { status: 401, body: { code: "UNAUTHORIZED", reason: "bad key" } },
      { status: 500, body: { code: "INTERNAL", reason: "boom" } },
    ])
    const results: unknown[] = []
    results.push(await client.getAgreements())
    results.push(await client.createCustomer(customerRequest, "k1"))
    results.push(await client.createCustomer(customerRequest, "k1b"))
    results.push(await client.getCustomer("Customer:1"))
    results.push(await client.createKycLink("Customer:1"))
    results.push(await client.listInternalAccounts({ customerId: "Customer:1" }))
    results.push(
      await client.createCard({ customerId: "Customer:1", fundingSource: "IA:3" }, "k2"),
    )
    results.push(await client.getCard("Card:1"))
    results.push(
      await client.updateCardStatus("Card:1", {
        status: "FROZEN",
        substatus: "END_USER_REQUEST",
        reason: "Cardholder request",
      }),
    )
    results.push(await client.revealCard("Card:1"))
    results.push(await client.listCardTransactions({ cardId: "Card:1", limit: 10 }))
    results.push(await client.fundInternalAccount("IA:3", 5000, "k3"))
    results.push(
      await client.simulateAuthorization("Card:1", {
        amountCents: 450,
        descriptor: "Blue Mountain Coffee",
        mcc: "5814",
      }),
    )
    results.push(await client.getCard("Card:2"))
    results.push(await client.revealCard("Card:3"))

    expect(logged).toHaveLength(15)
    expect(alerts).toHaveLength(2)
    const messages = results
      .filter((r): r is Error => r instanceof Error)
      .map((e) => e.message)
    expect(messages).toHaveLength(3)
    const seen = JSON.stringify([logged, alerts, messages])
    for (const value of [
      SECRET,
      AUTH,
      AUTH.slice("Basic ".length),
      PAN_URL,
      customerRequest.fullName,
      customerRequest.email,
      customerRequest.identifier,
      customerRequest.address.line1,
      customerRequest.agreementConsents[0].ipAddress,
      JSON.stringify(customerRequest),
      "Test Cardholder",
    ]) {
      expect(seen).not.toContain(value)
    }
  })
})

// Key tables: one per row of S02's key lists. `KeyTable<T>` names every key of T exactly
// once, as "required" when T requires it and "optional" when T marks it optional, so `tsc`
// fails when a table and its type differ by one key or by one required/optional mark.
type RequiredKeys<T> = {
  // eslint-disable-next-line @typescript-eslint/ban-types
  [K in keyof T]-?: {} extends Pick<T, K> ? never : K
}[keyof T]
type KeyTable<T> = {
  [K in keyof T]-?: K extends RequiredKeys<T> ? "required" : "optional"
}

const currencyKeys = {
  code: "required",
  decimals: "required",
  name: "optional",
  symbol: "optional",
} as const satisfies KeyTable<GridCurrency>
const moneyKeys = {
  amount: "required",
  currency: "required",
} as const satisfies KeyTable<GridMoney>
const addressKeys = {
  line1: "required",
  city: "required",
  state: "required",
  postalCode: "required",
  country: "required",
} as const satisfies KeyTable<GridAddress>
const consentKeys = {
  type: "required",
  termsVersion: "required",
  acceptedAt: "required",
  ipAddress: "required",
  acceptanceMethod: "required",
} as const satisfies KeyTable<GridConsent>
const endUserTermsKeys = {
  termsVersion: "required",
  acceptedAt: "required",
  ipAddress: "required",
  acceptanceMethod: "required",
} as const satisfies KeyTable<GridEndUserTermsConsent>
const customerKeys = {
  id: "required",
  platformCustomerId: "required",
  customerType: "required",
  fullName: "required",
  birthDate: "required",
  nationality: "required",
  address: "required",
  idType: "required",
  agreementConsents: "required",
  endUserTermsConsent: "required",
  kycStatus: "required",
  isDeleted: "required",
  createdAt: "required",
  updatedAt: "required",
} as const satisfies KeyTable<GridCustomer>
const capabilitiesKeys = {
  supports3dSecurePassword: "required",
  supportsDigitalWalletTokenization: "required",
  supportsPanReveal: "required",
  supportsVelocityLimits: "required",
} as const satisfies KeyTable<GridCardCapabilities>
const internalAccountKeys = {
  id: "required",
  customerId: "required",
  type: "required",
  status: "required",
  balance: "required",
  totalBalance: "required",
  cardCapabilities: "optional",
  createdAt: "required",
  updatedAt: "required",
} as const satisfies KeyTable<GridInternalAccount>
const cardKeys = {
  id: "required",
  customerId: "required",
  status: "required",
  statusReason: "optional",
  brand: "required",
  form: "required",
  currency: "required",
  last4: "required",
  expMonth: "required",
  expYear: "required",
  fundingSource: "required",
  pinStatus: "required",
  cardCapabilities: "required",
  maxNetworkRiskScore: "required",
  createdAt: "required",
  updatedAt: "required",
} as const satisfies KeyTable<GridCard>
const merchantKeys = {
  descriptor: "required",
  mcc: "required",
  country: "required",
  city: "optional",
  state: "optional",
} as const satisfies KeyTable<GridMerchant>
const transactionKeys = {
  id: "required",
  cardId: "required",
  customerId: "required",
  platformCustomerId: "required",
  accountId: "required",
  type: "required",
  status: "required",
  direction: "required",
  merchant: "required",
  description: "required",
  authorizedAmount: "required",
  settledAmount: "optional",
  fees: "required",
  cardDeclinedReason: "optional",
  issuerTransactionToken: "required",
  authorizedAt: "required",
  createdAt: "required",
  updatedAt: "required",
} as const satisfies KeyTable<GridCardTransaction>
const pageKeys = {
  data: "required",
  hasMore: "required",
  nextCursor: "optional",
  totalCount: "optional",
} as const satisfies KeyTable<GridPage<unknown>>
const agreementKeys = {
  type: "required",
  version: "required",
  url: "required",
} as const satisfies KeyTable<GridAgreement>
const agreementListKeys = {
  data: "required",
} as const satisfies KeyTable<GridAgreementList>
const simulateKeys = {
  issuerTransactionToken: "required",
} as const satisfies KeyTable<GridSimulateResult>
const errorBodyKeys = {
  code: "required",
  reason: "required",
  details: "optional",
} as const satisfies KeyTable<GridErrorBody>

type Shape = {
  name: string
  keys: Record<string, "required" | "optional">
  nested?: Record<string, Shape>
  rows?: Record<string, Shape>
}

const currency: Shape = { name: "GridCurrency", keys: currencyKeys }
const money: Shape = { name: "GridMoney", keys: moneyKeys, nested: { currency } }
const capabilities: Shape = { name: "GridCardCapabilities", keys: capabilitiesKeys }
const customer: Shape = {
  name: "GridCustomer",
  keys: customerKeys,
  nested: {
    address: { name: "GridAddress", keys: addressKeys },
    endUserTermsConsent: { name: "endUserTermsConsent", keys: endUserTermsKeys },
  },
  rows: { agreementConsents: { name: "GridConsent", keys: consentKeys } },
}
const internalAccount: Shape = {
  name: "GridInternalAccount",
  keys: internalAccountKeys,
  nested: { balance: money, totalBalance: money, cardCapabilities: capabilities },
}
const card: Shape = {
  name: "GridCard",
  keys: cardKeys,
  nested: { cardCapabilities: capabilities },
}
const transaction: Shape = {
  name: "GridCardTransaction",
  keys: transactionKeys,
  nested: {
    merchant: { name: "GridMerchant", keys: merchantKeys },
    authorizedAmount: money,
    settledAmount: money,
  },
}
const page = (row: Shape): Shape => ({
  name: `GridPage<${row.name}>`,
  keys: pageKeys,
  rows: { data: row },
})

// Walks a fixture object: every key it has is in its table, every required key is present,
// and every nested object and array row is checked the same way. Returns the problems and
// the names of the types it checked.
const checkShape = (
  value: unknown,
  shape: Shape,
  at: string,
  checked: string[],
): string[] => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return [`${at}: expected an object for ${shape.name}`]
  }
  checked.push(shape.name)
  const obj = value as Record<string, unknown>
  const problems: string[] = []
  for (const key of Object.keys(obj)) {
    if (!(key in shape.keys)) problems.push(`${at}.${key}: not in ${shape.name}'s list`)
  }
  for (const [key, mark] of Object.entries(shape.keys)) {
    if (mark === "required" && !(key in obj))
      problems.push(`${at}.${key}: required, missing`)
  }
  for (const [key, inner] of Object.entries(shape.nested ?? {})) {
    if (key in obj) problems.push(...checkShape(obj[key], inner, `${at}.${key}`, checked))
  }
  for (const [key, inner] of Object.entries(shape.rows ?? {})) {
    const rows = obj[key]
    if (!Array.isArray(rows)) {
      problems.push(`${at}.${key}: expected an array`)
      continue
    }
    rows.forEach((row, i) =>
      problems.push(...checkShape(row, inner, `${at}.${key}[${i}]`, checked)),
    )
  }
  return problems
}

describe("fixtures", () => {
  const cases: [string, Shape][] = [
    ["customer.json", customer],
    ["internal-accounts.json", page(internalAccount)],
    ["card.json", card],
    ["card-frozen.json", card],
    ["fund.json", internalAccount],
    ["simulate.json", { name: "GridSimulateResult", keys: simulateKeys }],
    ["transactions.json", page(transaction)],
    [
      "agreements.json",
      {
        name: "GridAgreementList",
        keys: agreementListKeys,
        rows: { data: { name: "GridAgreement", keys: agreementKeys } },
      },
    ],
    ["error-400.json", { name: "GridErrorBody", keys: errorBodyKeys }],
  ]

  it("each fixture has the keys its type lists", () => {
    const checked: string[] = []
    const problems = cases.flatMap(([file, shape]) =>
      checkShape(fixture(file), shape, file, checked),
    )
    expect(problems).toEqual([])
    // every table was reached at least once, nested ones included
    expect(new Set(checked)).toEqual(
      new Set([
        "GridCustomer",
        "GridAddress",
        "endUserTermsConsent",
        "GridConsent",
        "GridPage<GridInternalAccount>",
        "GridInternalAccount",
        "GridMoney",
        "GridCurrency",
        "GridCardCapabilities",
        "GridCard",
        "GridSimulateResult",
        "GridPage<GridCardTransaction>",
        "GridCardTransaction",
        "GridMerchant",
        "GridAgreementList",
        "GridAgreement",
        "GridErrorBody",
      ]),
    )
  })

  it("the checker refuses an extra key and a missing required key", () => {
    const real = fixture("card.json") as Record<string, unknown>
    const missing = { ...real }
    delete missing.last4
    expect(checkShape({ ...real, platformCardId: "x" }, card, "card", [])).toEqual([
      "card.platformCardId: not in GridCard's list",
    ])
    expect(checkShape(missing, card, "card", [])).toEqual([
      "card.last4: required, missing",
    ])
  })

  it("the transactions fixture has one DECLINED row with a reason and one AUTHORIZED row without", () => {
    const rows = (fixture("transactions.json") as GridPage<GridCardTransaction>).data
    expect(rows.map((r) => r.status)).toEqual(["DECLINED", "AUTHORIZED"])
    expect(rows[0].cardDeclinedReason).toBe("CARD_NOT_ACTIVE")
    expect("cardDeclinedReason" in rows[1]).toBe(false)
  })
})
