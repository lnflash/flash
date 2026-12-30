import {
  DOLLAR_ACCOUNT_WAIT_MS,
  buildCreateCustomerRequest,
  createIdentityLink,
  currentTerms,
  customerEmail,
  freezeVirtualCard,
  getVirtualCardState,
  issueVirtualCard,
  listVirtualCardPurchases,
  PURCHASE_CURSOR_MAX_LENGTH,
  revealVirtualCard,
  startVirtualCard,
  termsVersionOf,
  testAddMoney,
  testPurchase,
  TEST_MERCHANTS,
  VirtualCardState,
} from "@app/virtual-card"
import { dollarAccountIdOf, virtualCardLogger } from "@app/virtual-card/common"
import { GridApi } from "@services/grid/api"
import {
  GridApiError,
  GridCardExistsError,
  GridDisabledError,
  GridInvalidInputError,
  GridNotReadyError,
  GridTermsOutdatedError,
  GridTestOnlyError,
  GridTimeoutError,
  GridUnavailableError,
} from "@services/grid/errors"
import { GridCardStatus, GridCustomer } from "@services/grid/types"

import { FakeGrid, createFakeGrid } from "../../services/grid/fake-grid"

import {
  MemoryCardholders,
  MemoryIssueStore,
  createMemoryCardholders,
  createMemoryIssueStore,
} from "./memory-issue-store"

const AGREEMENT_TYPES = [
  "LIGHTSPARK_END_USER_TERMS",
  "LIGHTSPARK_E_SIGN_CONSENT",
  "LIGHTSPARK_PRIVACY_POLICY",
]

const mockConfig = {
  enabled: true,
  sandboxTools: true,
  minAccountLevel: 1,
  agreementTypes: [...AGREEMENT_TYPES],
  fallbackEmailDomain: "getflash.io",
  testIdentity: {
    birthDate: "1990-01-15",
    idType: "SSN",
    identifier: "123-45-6789",
    addressLine1: "100 Test Street",
    city: "Miami",
    state: "FL",
    postalCode: "33101",
    country: "US",
  },
  webhook: { publicKey: "" },
}

type MockEnv = {
  api: GridApi & FakeGrid
  cards: MemoryIssueStore
  holders: MemoryCardholders
  getIdentity: (id: string) => Promise<unknown>
}

const mockEnv = {} as MockEnv

jest.mock("@config", () => ({
  ...jest.requireActual("@config"),
  get GridConfig() {
    return mockConfig
  },
}))

jest.mock("@services/grid", () => {
  const actual = jest.requireActual("@services/grid")
  return {
    ...actual,
    gridApi: () => mockEnv.api,
    gridSandboxTools: () => (actual.sandboxToolsOn(mockConfig) ? mockEnv.api : undefined),
  }
})

// The push sender pulls in the notification stack, whose Redis client would keep jest from
// exiting; no flow here sends a push.
jest.mock("@app/virtual-card/send-push", () => ({
  sendVirtualCardPushBestEffort: jest.fn(),
}))

jest.mock("@services/lock", () => ({
  redlock: ({ asyncFn }: { asyncFn: (signal: unknown) => Promise<unknown> }) =>
    asyncFn(undefined),
}))

jest.mock("@services/kratos", () => ({
  IdentityRepository: () => ({
    getIdentity: (id: string) => mockEnv.getIdentity(id),
  }),
}))

jest.mock("@services/mongoose/grid-cardholders", () => ({
  createCardholder: (...args: never[]) =>
    mockEnv.holders.createCardholder(...(args as [never])),
  findCardholderByAccountId: (id: string) =>
    mockEnv.holders.findCardholderByAccountId(id),
  findCardholderByCustomerId: (id: string) =>
    mockEnv.holders.findCardholderByCustomerId(id),
  updateCardholderKyc: (id: string, status: string) =>
    mockEnv.holders.updateCardholderKyc(id, status),
  setCardholderDollarAccount: (id: string, accountId: string) =>
    mockEnv.holders.setCardholderDollarAccount(id, accountId),
}))

jest.mock("@services/mongoose/grid-cards", () => {
  const actual = jest.requireActual("@services/mongoose/grid-cards")
  return {
    ...actual,
    get mongoIssueStore() {
      return mockEnv.cards.store
    },
    findLive: (id: string) => mockEnv.cards.store.findLive(id),
    findLiveCardByAccountId: (id: string) => mockEnv.cards.findLiveCardByAccountId(id),
    attachCardId: (...args: never[]) =>
      mockEnv.cards.attachCardId(...(args as [never, never])),
    applyCardUpdate: (...args: never[]) =>
      mockEnv.cards.applyCardUpdate(...(args as [never, never])),
  }
})

const LEGAL_NAME = "Ada Q Cardholder"
const IP = "203.0.113.77"
const ACCOUNT = {
  id: "acct-1",
  level: 2,
  kratosUserId: "kratos-1",
} as unknown as Account

let clockMs = Date.parse("2026-12-11T12:00:00.000Z")
const now = () => new Date(clockMs)

const setup = ({
  cardStartsAs,
  store,
}: { cardStartsAs?: GridCardStatus; store?: MemoryIssueStore } = {}) => {
  const fake = createFakeGrid({ now, cardStartsAs })
  mockEnv.api = fake
  mockEnv.cards = store ?? createMemoryIssueStore()
  mockEnv.holders = createMemoryCardholders()
  mockEnv.getIdentity = async () => ({
    id: "kratos-1",
    email: "holder@getflash.io",
    emailVerified: true,
  })
  return fake
}

const ok = <T>(value: T): Exclude<T, Error> => {
  if (value instanceof Error) throw value
  return value as Exclude<T, Error>
}

const termsVersion = async () => ok(await currentTerms(mockEnv.api)).version

const start = async () =>
  startVirtualCard({
    account: ACCOUNT,
    legalName: LEGAL_NAME,
    termsVersion: await termsVersion(),
    acceptTerms: true,
    ip: IP,
  })

const callsOf = (fake: FakeGrid, method: string) =>
  fake.calls.filter((call) => call.method === method)

const usdBalance = async (fake: FakeGrid) => {
  const customerId = mockEnv.holders.rows[0].customerId
  const page = ok(await fake.listInternalAccounts({ customerId }))
  const usd = page.data.find((a) => a.balance.currency.code === "USD")
  if (!usd) throw new Error("no USD account")
  return { balance: usd.balance.amount, total: usd.totalBalance.amount }
}

beforeEach(() => {
  mockConfig.enabled = true
  mockConfig.sandboxTools = true
  mockConfig.minAccountLevel = 1
  mockConfig.agreementTypes = [...AGREEMENT_TYPES]
  clockMs += 60_000
})

describe("virtual card flows", () => {
  it("the whole happy path: start, READY, issue, ACTIVE, fund, purchase, freeze, frozen purchase", async () => {
    const fake = setup()
    const notStarted = ok(await getVirtualCardState(ACCOUNT))
    expect(notStarted.step).toBe("NOT_STARTED")

    const ready = ok(await start())
    expect(ready.step).toBe("READY")
    expect(ready.card).toBeUndefined()

    const issued = ok(await issueVirtualCard(ACCOUNT))
    expect(issued.step).toBe("ACTIVE")
    expect(issued.card).toMatchObject({ status: "ACTIVE", last4: "1111", brand: "VISA" })

    const funded = ok(await testAddMoney({ account: ACCOUNT, amountCents: 5000 }))
    expect(funded.balance).toEqual({
      availableCents: 5000,
      pendingCents: 0,
      currency: "USD",
    })

    const bought = ok(
      await testPurchase({ account: ACCOUNT, amountCents: 450, merchant: "COFFEE" }),
    )
    expect(bought.purchases).toHaveLength(1)
    expect(bought.purchases[0]).toMatchObject({
      merchant: "Blue Mountain Coffee",
      amountCents: 450,
      currency: "USD",
      isCredit: false,
      status: "PENDING",
    })
    expect(bought.balance).toEqual({
      availableCents: 4550,
      pendingCents: 450,
      currency: "USD",
    })

    const frozen = ok(await freezeVirtualCard({ account: ACCOUNT, frozen: true }))
    expect(frozen.step).toBe("FROZEN")
    expect(frozen.card?.status).toBe("FROZEN")

    const declined = ok(
      await testPurchase({ account: ACCOUNT, amountCents: 450, merchant: "COFFEE" }),
    )
    expect(declined.purchases[0]).toMatchObject({
      status: "DECLINED",
      declineReason: "CARD_FROZEN",
      merchant: "Blue Mountain Coffee",
    })

    const unfrozen = ok(await freezeVirtualCard({ account: ACCOUNT, frozen: false }))
    expect(unfrozen.step).toBe("ACTIVE")
    expect(mockEnv.cards.rows[0].status).toBe("ACTIVE")

    const link = ok(await revealVirtualCard(ACCOUNT))
    expect(link.url.startsWith("data:text/html")).toBe(true)
    expect(link.expiresAt).toBeInstanceOf(Date)
    expect(callsOf(fake, "createCustomer")).toHaveLength(1)
    expect(callsOf(fake, "createCard")).toHaveLength(1)
  })

  it("each step refused out of order with GridNotReadyError", async () => {
    setup()
    expect(await createIdentityLink(ACCOUNT)).toBeInstanceOf(GridNotReadyError)
    expect(await issueVirtualCard(ACCOUNT)).toBeInstanceOf(GridNotReadyError)
    expect(await revealVirtualCard(ACCOUNT)).toBeInstanceOf(GridNotReadyError)
    expect(await freezeVirtualCard({ account: ACCOUNT, frozen: true })).toBeInstanceOf(
      GridNotReadyError,
    )
    expect(await testAddMoney({ account: ACCOUNT, amountCents: 100 })).toBeInstanceOf(
      GridNotReadyError,
    )
    expect(
      await testPurchase({ account: ACCOUNT, amountCents: 100, merchant: "TAXI" }),
    ).toBeInstanceOf(GridNotReadyError)

    ok(await start())
    expect(await start()).toBeInstanceOf(GridNotReadyError)
    // APPROVED at creation: no identity check is needed.
    expect(await createIdentityLink(ACCOUNT)).toBeInstanceOf(GridNotReadyError)
    expect(await revealVirtualCard(ACCOUNT)).toBeInstanceOf(GridNotReadyError)
    expect(await testAddMoney({ account: ACCOUNT, amountCents: 100 })).toBeInstanceOf(
      GridNotReadyError,
    )

    mockConfig.minAccountLevel = 3
    setup()
    expect(await start()).toBeInstanceOf(GridNotReadyError)
  })

  it("disabled gives OFF and GridDisabledError", async () => {
    const fake = setup()
    mockConfig.enabled = false
    const state = ok(await getVirtualCardState(ACCOUNT))
    expect(state).toEqual({ step: "OFF", purchases: [], testTools: false })
    expect(
      await startVirtualCard({
        account: ACCOUNT,
        legalName: LEGAL_NAME,
        termsVersion: "x",
        acceptTerms: true,
        ip: IP,
      }),
    ).toBeInstanceOf(GridDisabledError)
    expect(await issueVirtualCard(ACCOUNT)).toBeInstanceOf(GridDisabledError)
    expect(await createIdentityLink(ACCOUNT)).toBeInstanceOf(GridDisabledError)
    expect(await revealVirtualCard(ACCOUNT)).toBeInstanceOf(GridDisabledError)
    expect(await freezeVirtualCard({ account: ACCOUNT, frozen: true })).toBeInstanceOf(
      GridDisabledError,
    )
    expect(fake.calls).toHaveLength(0)
  })

  it("test tools refused when sandboxTools is false", async () => {
    const fake = setup()
    ok(await start())
    ok(await issueVirtualCard(ACCOUNT))
    mockConfig.sandboxTools = false
    expect(ok(await getVirtualCardState(ACCOUNT)).testTools).toBe(false)
    expect(await testAddMoney({ account: ACCOUNT, amountCents: 100 })).toBeInstanceOf(
      GridTestOnlyError,
    )
    expect(
      await testPurchase({ account: ACCOUNT, amountCents: 100, merchant: "COFFEE" }),
    ).toBeInstanceOf(GridTestOnlyError)
    expect(callsOf(fake, "fundInternalAccount")).toHaveLength(0)
    expect(callsOf(fake, "simulateAuthorization")).toHaveLength(0)
  })

  it("test tools refused when enabled is false with sandboxTools true", async () => {
    const fake = setup()
    ok(await start())
    ok(await issueVirtualCard(ACCOUNT))
    mockConfig.enabled = false
    mockConfig.sandboxTools = true
    expect(await testAddMoney({ account: ACCOUNT, amountCents: 100 })).toBeInstanceOf(
      GridTestOnlyError,
    )
    expect(
      await testPurchase({ account: ACCOUNT, amountCents: 100, merchant: "COFFEE" }),
    ).toBeInstanceOf(GridTestOnlyError)
    expect(callsOf(fake, "fundInternalAccount")).toHaveLength(0)
    expect(callsOf(fake, "simulateAuthorization")).toHaveLength(0)
  })

  it("test money and purchase amounts out of range are refused", async () => {
    setup()
    ok(await start())
    ok(await issueVirtualCard(ACCOUNT))
    for (const amountCents of [0, 50001, 1.5]) {
      expect(
        (await testAddMoney({ account: ACCOUNT, amountCents })) instanceof Error,
      ).toBe(true)
    }
    ok(await testAddMoney({ account: ACCOUNT, amountCents: 50000 }))
  })

  it("a card ACTIVE in the create response gives state ACTIVE at once", async () => {
    const fake = setup()
    ok(await start())
    const before = fake.calls.length
    const state = ok(await issueVirtualCard(ACCOUNT))
    expect(state.step).toBe("ACTIVE")
    const during = fake.calls.slice(before).map((call) => call.method)
    expect(during).toContain("createCard")
    expect(during).not.toContain("getCard")
    expect(mockEnv.cards.rows[0]).toMatchObject({ status: "ACTIVE", live: true })
  })

  it("a PROCESSING card shows ISSUING until it turns ACTIVE", async () => {
    const fake = setup({ cardStartsAs: "PROCESSING" })
    ok(await start())
    const issued = ok(await issueVirtualCard(ACCOUNT))
    expect(issued.step).toBe("ISSUING")
    expect(issued.card?.status).toBe("PROCESSING")
    expect(ok(await getVirtualCardState(ACCOUNT)).step).toBe("ISSUING")
    ok(await fake.activateCard(issued.card?.id ?? ""))
    const active = ok(await getVirtualCardState(ACCOUNT))
    expect(active.step).toBe("ACTIVE")
    expect(mockEnv.cards.rows[0].status).toBe("ACTIVE")
  })

  it("a timeout on create card is retried with the same key and gives one card", async () => {
    const fake = setup()
    ok(await start())
    fake.failNextCreateCardAfterCommit()
    expect(await issueVirtualCard(ACCOUNT)).toBeInstanceOf(GridTimeoutError)
    expect(mockEnv.cards.rows).toHaveLength(1)
    expect(mockEnv.cards.rows[0]).toMatchObject({ status: "PENDING", live: true })
    expect(mockEnv.cards.rows[0].cardId).toBeUndefined()

    const inserts = () =>
      mockEnv.cards.calls.filter((call) => call.method === "insertPending").length
    const insertsBefore = inserts()
    const state = ok(await issueVirtualCard(ACCOUNT))
    expect(inserts()).toBe(insertsBefore) // step 1 reused the PENDING row

    const creates = callsOf(fake, "createCard")
    expect(creates).toHaveLength(2)
    expect(creates.map((call) => call.args[1])).toEqual([
      "flash-card-acct-1-1",
      "flash-card-acct-1-1",
    ])
    const cardId = state.card?.id ?? ""
    ok(await fake.getCard(cardId))
    expect(await fake.getCard(cardId.replace(/1$/, "2"))).toBeInstanceOf(Error)
    expect(mockEnv.cards.rows).toHaveLength(1)
    expect(mockEnv.cards.rows[0].cardId).toBe(cardId)
    expect(state.step).toBe("ACTIVE")
  })

  it("a timed-out issue is recovered by the next state read with the same key", async () => {
    const fake = setup()
    ok(await start())
    fake.failNextCreateCardAfterCommit()
    expect(await issueVirtualCard(ACCOUNT)).toBeInstanceOf(GridTimeoutError)

    const state = ok(await getVirtualCardState(ACCOUNT))
    expect(state.step).toBe("ACTIVE")
    const creates = callsOf(fake, "createCard")
    expect(creates.map((call) => call.args[1])).toEqual([
      "flash-card-acct-1-1",
      "flash-card-acct-1-1",
    ])
    // A fresh reservation re-posts its key; it does not ask for the customer's cards.
    expect(callsOf(fake, "listCards")).toHaveLength(0)
    expect(mockEnv.cards.rows).toHaveLength(1)
    expect(mockEnv.cards.rows[0].cardId).toBe(state.card?.id)
    expect(await issueVirtualCard(ACCOUNT)).toBeInstanceOf(GridCardExistsError)
  })

  it("a stale reservation adopts the live card the provider already holds", async () => {
    const fake = setup()
    ok(await start())
    fake.failNextCreateCardAfterCommit()
    expect(await issueVirtualCard(ACCOUNT)).toBeInstanceOf(GridTimeoutError)
    mockEnv.cards.rows[0].createdAt = new Date(Date.now() - 10 * 60 * 1000)

    const state = ok(await issueVirtualCard(ACCOUNT))
    expect(state.step).toBe("ACTIVE")
    expect(callsOf(fake, "listCards")).toHaveLength(1)
    // No second POST /cards: the card the first call made is adopted.
    expect(callsOf(fake, "createCard")).toHaveLength(1)
    expect(mockEnv.cards.rows[0].cardId).toBe("Card:00000000-0000-0000-0000-000000000001")
  })

  it("a stale reservation with no card at the provider is issued once with its stored key", async () => {
    const fake = setup()
    ok(await start())
    ok(await mockEnv.cards.store.insertPending("acct-1", "flash-card-acct-1-1"))
    mockEnv.cards.rows[0].createdAt = new Date(Date.now() - 10 * 60 * 1000)

    const state = ok(await getVirtualCardState(ACCOUNT))
    expect(state.step).toBe("ACTIVE")
    expect(callsOf(fake, "listCards")).toHaveLength(1)
    const creates = callsOf(fake, "createCard")
    expect(creates.map((call) => call.args[1])).toEqual(["flash-card-acct-1-1"])
    expect(mockEnv.cards.rows[0].cardId).toBe(state.card?.id)
  })

  it("a reservation the provider refuses for good shows READY, not ISSUING", async () => {
    const fake = setup()
    ok(await start())
    ok(await mockEnv.cards.store.insertPending("acct-1", "flash-card-acct-1-1"))
    mockEnv.holders.rows[0].internalAccountId = "InternalAccount:unknown"

    const state = ok(await getVirtualCardState(ACCOUNT))
    expect(state.step).toBe("READY")
    expect(callsOf(fake, "createCard")).toHaveLength(1)
    expect(mockEnv.cards.rows[0].cardId).toBeUndefined()
  })

  it("two issue calls at once give one card", async () => {
    const fake = setup({ store: createMemoryIssueStore({ barrier: 2 }) })
    ok(await start())
    const [first, second] = await Promise.all([
      issueVirtualCard(ACCOUNT),
      issueVirtualCard(ACCOUNT),
    ])
    const results: VirtualCardState[] = [ok(first), ok(second)]

    const creates = callsOf(fake, "createCard")
    expect(creates).toHaveLength(2)
    expect(creates.map((call) => call.args[1])).toEqual([
      "flash-card-acct-1-1",
      "flash-card-acct-1-1",
    ])
    const inserts = mockEnv.cards.calls.filter((call) => call.method === "insertPending")
    expect(inserts).toHaveLength(2)
    expect(mockEnv.cards.rows).toHaveLength(1)
    const cardId = mockEnv.cards.rows[0].cardId
    expect(cardId).toBe(results[0].card?.id)
    expect(results.map((r) => r.step)).toEqual(["ACTIVE", "ACTIVE"])
    expect(results[1].card?.id).toBe(cardId)
    // The fake holds one card: the next number was never used.
    expect(await fake.getCard((cardId ?? "").replace(/1$/, "2"))).toBeInstanceOf(Error)
  })

  it("issue with a live card is refused", async () => {
    const fake = setup()
    ok(await start())
    ok(await issueVirtualCard(ACCOUNT))
    const before = callsOf(fake, "createCard").length
    expect(await issueVirtualCard(ACCOUNT)).toBeInstanceOf(GridCardExistsError)
    expect(callsOf(fake, "createCard")).toHaveLength(before)
  })

  it("a frozen test purchase sends the 003 suffix and is declined CARD_FROZEN", async () => {
    const fake = setup()
    ok(await start())
    ok(await issueVirtualCard(ACCOUNT))
    ok(await testAddMoney({ account: ACCOUNT, amountCents: 5000 }))
    ok(await freezeVirtualCard({ account: ACCOUNT, frozen: true }))
    const before = await usdBalance(fake)

    const state = ok(
      await testPurchase({ account: ACCOUNT, amountCents: 450, merchant: "COFFEE" }),
    )
    const sims = callsOf(fake, "simulateAuthorization")
    const last = sims[sims.length - 1].args[1] as { descriptor: string }
    expect(last.descriptor).toBe("Blue Mountain Coffee003")
    expect(state.purchases[0]).toMatchObject({
      status: "DECLINED",
      declineReason: "CARD_FROZEN",
      merchant: "Blue Mountain Coffee",
    })
    expect(await usdBalance(fake)).toEqual(before)
    expect(state.balance).toEqual({
      availableCents: 5000,
      pendingCents: 0,
      currency: "USD",
    })
  })

  it("an active test purchase sends no suffix", async () => {
    const fake = setup()
    ok(await start())
    ok(await issueVirtualCard(ACCOUNT))
    ok(await testAddMoney({ account: ACCOUNT, amountCents: 5000 }))
    ok(await testPurchase({ account: ACCOUNT, amountCents: 450, merchant: "COFFEE" }))
    const sims = callsOf(fake, "simulateAuthorization")
    const last = sims[sims.length - 1].args[1] as { descriptor: string; mcc: string }
    expect(last.descriptor).toBe("Blue Mountain Coffee")
    expect(last.mcc).toBe("5814")
  })

  it("every test merchant's base descriptor is at most 22 characters", () => {
    for (const merchant of Object.values(TEST_MERCHANTS)) {
      expect(merchant.descriptor.length).toBeLessThanOrEqual(22)
    }
  })

  it("terms list the three served documents with an opaque version", async () => {
    setup()
    const terms = ok(await currentTerms(mockEnv.api))
    expect(terms.documents.map(({ kind, url }) => ({ kind, url }))).toEqual([
      { kind: "USER_TERMS", url: "https://terms.test/end-user" },
      { kind: "E_SIGN", url: "https://terms.test/e-sign" },
      { kind: "PRIVACY", url: "https://terms.test/privacy" },
    ])
    expect(terms.version).toMatch(/^[0-9a-f]{16}$/)

    const state = ok(await getVirtualCardState(ACCOUNT))
    expect(state.terms).toEqual({
      version: terms.version,
      documents: terms.documents.map(({ kind, url }) => ({ kind, url })),
    })

    const bumped: GridApi = {
      ...mockEnv.api,
      getAgreements: async () => [
        { type: AGREEMENT_TYPES[0], version: "V2", url: "https://terms.test/end-user" },
        { type: AGREEMENT_TYPES[1], version: "V1", url: "https://terms.test/e-sign" },
        { type: AGREEMENT_TYPES[2], version: "V1", url: "https://terms.test/privacy" },
      ],
    }
    const next = ok(await currentTerms(bumped))
    expect(next.version).toMatch(/^[0-9a-f]{16}$/)
    expect(next.version).not.toBe(terms.version)
    expect(termsVersionOf([...terms.documents].reverse())).toBe(terms.version)
  })

  it("a configured type Grid does not serve gives GridUnavailableError", async () => {
    setup()
    mockConfig.agreementTypes = [...AGREEMENT_TYPES, "LIGHTSPARK_SOMETHING_NEW"]
    expect(await currentTerms(mockEnv.api)).toBeInstanceOf(GridUnavailableError)
  })

  it("a stale termsVersion and a forged one give GridTermsOutdatedError", async () => {
    const fake = setup()
    const stale = termsVersionOf(AGREEMENT_TYPES.map((type) => ({ type, version: "V0" })))
    for (const version of [stale, "0000000000000000", ""]) {
      expect(
        await startVirtualCard({
          account: ACCOUNT,
          legalName: LEGAL_NAME,
          termsVersion: version,
          acceptTerms: true,
          ip: IP,
        }),
      ).toBeInstanceOf(GridTermsOutdatedError)
    }
    expect(callsOf(fake, "createCustomer")).toHaveLength(0)
    expect(mockEnv.holders.rows).toHaveLength(0)
  })

  it("start refuses an unaccepted box or a name that is not two words", async () => {
    const fake = setup()
    const version = await termsVersion()
    const base = { account: ACCOUNT, termsVersion: version, ip: IP }
    for (const attempt of [
      { ...base, legalName: LEGAL_NAME, acceptTerms: false },
      { ...base, legalName: "Ada", acceptTerms: true },
      { ...base, legalName: "  ", acceptTerms: true },
      { ...base, legalName: `Ada ${"x".repeat(100)}`, acceptTerms: true },
    ]) {
      expect((await startVirtualCard(attempt)) instanceof Error).toBe(true)
    }
    expect(callsOf(fake, "createCustomer")).toHaveLength(0)
  })

  it("start stores the cardholder with every consent and the dollar account", async () => {
    const fake = setup()
    ok(await start())
    const created = callsOf(fake, "createCustomer")
    expect(created).toHaveLength(1)
    expect(created[0].args[1]).toBe("flash-cust-acct-1")
    const holder = mockEnv.holders.rows[0]
    expect(holder.consents.map((c) => c.type)).toEqual(AGREEMENT_TYPES)
    expect(holder.consents.every((c) => c.termsVersion === "V1")).toBe(true)
    const page = ok(await fake.listInternalAccounts({ customerId: holder.customerId }))
    const usd = page.data.find((a) => a.type === "INTERNAL_FIAT")
    expect(holder.internalAccountId).toBe(usd?.id)
    expect(holder.kycStatus).toBe("APPROVED")
  })

  it("the customer request matches the accepted probe body", () => {
    // runs/probe/customer.json, the body the sandbox accepted, with fake values.
    const probe = {
      platformCustomerId: "probe-1",
      customerType: "INDIVIDUAL",
      fullName: "Test Cardholder",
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
      agreementConsents: AGREEMENT_TYPES.map((type) => ({
        type,
        termsVersion: "V1",
        acceptedAt: "2026-12-11T04:56:11Z",
        ipAddress: "198.51.100.24",
        acceptanceMethod: "CLICK_TO_ACCEPT",
      })),
      email: "probe-1@getflash.io",
    }
    const request = buildCreateCustomerRequest({
      accountId: "acct-1",
      legalName: LEGAL_NAME,
      email: "holder@getflash.io",
      terms: {
        version: "v",
        documents: AGREEMENT_TYPES.map((type, i) => ({
          kind: "OTHER" as const,
          url: `https://terms.test/${i}`,
          type,
          version: "V1",
        })),
      },
      ip: IP,
      acceptedAt: "2026-12-11T04:56:11Z",
      testIdentity: mockConfig.testIdentity,
    })
    const keys = (value: object) => Object.keys(value).sort()
    expect(keys(request)).toEqual(keys(probe))
    expect(keys(request.address)).toEqual(keys(probe.address))
    expect(request.agreementConsents).toHaveLength(3)
    for (const consent of request.agreementConsents) {
      expect(keys(consent)).toEqual(keys(probe.agreementConsents[0]))
    }
    expect(request.agreementConsents.map((c) => c.type)).toEqual(AGREEMENT_TYPES)
    expect(request).toMatchObject({
      platformCustomerId: "acct-1",
      fullName: LEGAL_NAME,
      nationality: "US",
      countryOfIssuance: "US",
    })
  })

  it("the email is the verified account email", async () => {
    setup()
    expect(await customerEmail(ACCOUNT)).toBe("holder@getflash.io")
  })

  it("an unverified or missing email uses the fallback address", async () => {
    setup()
    mockEnv.getIdentity = async () => ({
      id: "kratos-1",
      email: "holder@getflash.io",
      emailVerified: false,
    })
    expect(await customerEmail(ACCOUNT)).toBe("card-acct-1@getflash.io")
    mockEnv.getIdentity = async () => ({ id: "kratos-1", phone: "+15550001" })
    expect(await customerEmail(ACCOUNT)).toBe("card-acct-1@getflash.io")
  })

  it("a Kratos error uses the fallback address", async () => {
    setup()
    mockEnv.getIdentity = async () => new Error("kratos down")
    expect(await customerEmail(ACCOUNT)).toBe("card-acct-1@getflash.io")
    mockEnv.getIdentity = async () => {
      throw new Error("kratos threw")
    }
    expect(await customerEmail(ACCOUNT)).toBe("card-acct-1@getflash.io")
  })

  it("a card status event that arrived before attachCardId is repaired by the next getVirtualCardState", async () => {
    const fake = setup({ cardStartsAs: "PROCESSING" })
    ok(await start())
    fake.failNextCreateCardAfterCommit()
    expect(await issueVirtualCard(ACCOUNT)).toBeInstanceOf(GridTimeoutError)

    // The provider activates the card and its event arrives while our row has no card id.
    expect(callsOf(fake, "createCard")).toHaveLength(1)
    const created = ok(await fake.getCard("Card:00000000-0000-0000-0000-000000000001"))
    ok(await fake.activateCard(created.id))
    const [event] = fake.takeEvents()
    expect(event.type).toBe("CARD.STATUS_CHANGE")
    const activated = ok(await fake.getCard(created.id))
    // S07 applies the event with applyCardUpdate; no row carries this card id yet.
    expect(await mockEnv.cards.applyCardUpdate(activated.id, activated)).toBe(false)

    // The retry attaches the card as created (PROCESSING); the next read repairs it.
    const issued = ok(await issueVirtualCard(ACCOUNT))
    expect(issued.step).toBe("ISSUING")
    expect(mockEnv.cards.rows[0].status).toBe("PROCESSING")
    const state = ok(await getVirtualCardState(ACCOUNT))
    expect(state.step).toBe("ACTIVE")
    expect(mockEnv.cards.rows[0]).toMatchObject({ cardId: created.id, status: "ACTIVE" })
  })

  it("HOLD gives IDENTITY_PENDING", async () => {
    const fake = setup()
    ok(await start())
    const holder = mockEnv.holders.rows[0]
    holder.kycStatus = "HOLD"
    const customer = ok(await fake.getCustomer(holder.customerId))
    mockEnv.api = {
      ...fake,
      getCustomer: async (): Promise<GridCustomer> => ({
        ...customer,
        kycStatus: "HOLD",
      }),
    }
    const state = ok(await getVirtualCardState(ACCOUNT))
    expect(state.step).toBe("IDENTITY_PENDING")
    expect(await issueVirtualCard(ACCOUNT)).toBeInstanceOf(GridNotReadyError)
    const link = ok(await createIdentityLink(ACCOUNT))
    expect(link.url).toBe("https://kyc.test/link")
  })

  it("PENDING_AUTH gives ISSUING", async () => {
    setup({ cardStartsAs: "PENDING_AUTH" })
    ok(await start())
    const issued = ok(await issueVirtualCard(ACCOUNT))
    expect(issued.step).toBe("ISSUING")
    expect(issued.card?.status).toBe("PROCESSING")
    const state = ok(await getVirtualCardState(ACCOUNT))
    expect(state.step).toBe("ISSUING")
    expect(state.card?.status).toBe("PROCESSING")
  })

  it("a REJECTED cardholder is re-read and becomes READY", async () => {
    const fake = setup()
    ok(await start())
    mockEnv.holders.rows[0].kycStatus = "REJECTED"
    const before = callsOf(fake, "getCustomer").length
    const state = ok(await getVirtualCardState(ACCOUNT))
    expect(callsOf(fake, "getCustomer")).toHaveLength(before + 1)
    expect(state.step).toBe("READY")
    expect(mockEnv.holders.rows[0].kycStatus).toBe("APPROVED")
    // Once APPROVED, no further re-read.
    ok(await getVirtualCardState(ACCOUNT))
    expect(callsOf(fake, "getCustomer")).toHaveLength(before + 1)
  })

  it("a freeze that answers 409 counts as success when the card is already in that state", async () => {
    const fake = setup()
    ok(await start())
    ok(await issueVirtualCard(ACCOUNT))
    ok(await freezeVirtualCard({ account: ACCOUNT, frozen: true }))
    const again = ok(await freezeVirtualCard({ account: ACCOUNT, frozen: true }))
    expect(again.step).toBe("FROZEN")
    expect(callsOf(fake, "getCard").length).toBeGreaterThan(0)
  })

  it("a purchase read failure gives an empty list", async () => {
    const fake = setup()
    ok(await start())
    ok(await issueVirtualCard(ACCOUNT))
    mockEnv.api = {
      ...fake,
      listCardTransactions: async () => new GridUnavailableError("down"),
    }
    const state = ok(await getVirtualCardState(ACCOUNT))
    expect(state.step).toBe("ACTIVE")
    expect(state.purchases).toEqual([])
  })

  it("a card read failure shows the stored FROZEN card from a Mongoose-like document", async () => {
    const fake = setup()
    ok(await start())
    ok(await issueVirtualCard(ACCOUNT))
    ok(await freezeVirtualCard({ account: ACCOUNT, frozen: true }))
    const stored = mockEnv.cards.rows[0]
    expect(stored.status).toBe("FROZEN")
    expect(stored.last4).toBeDefined()

    // The real repository returns a document whose fields are prototype getters, so a
    // spread of it keeps none of them. The memory store's plain copies hid that.
    mockEnv.cards.findLiveCardByAccountId = async () => asDocument(stored)
    mockEnv.api = {
      ...fake,
      getCard: async () => new GridUnavailableError("down"),
    }
    const state = ok(await getVirtualCardState(ACCOUNT))
    expect(state.step).toBe("FROZEN")
    expect(state.card?.status).toBe("FROZEN")
    expect(state.card?.last4).toBe(stored.last4)
  })
})

// Like a Mongoose document: the schema fields are getters on the prototype and not own
// enumerable properties.
const asDocument = <T extends object>(plain: T): T => {
  const getters: PropertyDescriptorMap = {}
  for (const [key, value] of Object.entries(plain)) {
    getters[key] = { get: () => value, enumerable: false }
  }
  const doc = Object.create(Object.defineProperties({}, getters)) as T
  expect({ ...doc }).toEqual({})
  return doc
}

describe("start when the provider is slow or the customer already exists (ENG-927)", () => {
  const recordSleeps = () => {
    const slept: number[] = []
    const sleep = async (ms: number) => {
      slept.push(ms)
    }
    return { slept, sleep }
  }

  const startWith = async (
    sleep: (ms: number) => Promise<void>,
    account: Account = ACCOUNT,
  ) =>
    startVirtualCard({
      account,
      legalName: LEGAL_NAME,
      termsVersion: await termsVersion(),
      acceptTerms: true,
      ip: IP,
      sleep,
    })

  const usdIdOf = async (fake: FakeGrid, customerId: string) => {
    const page = ok(await fake.listInternalAccounts({ customerId }))
    return page.data.find((a) => a.balance.currency.code === "USD")?.id
  }

  it("the first tap ends READY when the dollar account appears a moment late", async () => {
    const fake = setup()
    fake.delayAccounts(2)
    const { slept, sleep } = recordSleeps()

    const state = ok(await startWith(sleep))
    expect(state.step).toBe("READY")
    expect(slept).toEqual([500, 1000])
    expect(callsOf(fake, "createCustomer")).toHaveLength(1)
    const holder = mockEnv.holders.rows[0]
    expect(holder.internalAccountId).toBe(await usdIdOf(fake, holder.customerId))

    const issued = ok(await issueVirtualCard(ACCOUNT))
    expect(issued.step).toBe("ACTIVE")
  })

  it("saves the row when the account never appears in the wait; a later state read completes it", async () => {
    const fake = setup()
    fake.delayAccounts(Infinity)
    const { slept, sleep } = recordSleeps()

    const state = ok(await startWith(sleep))
    expect(state.step).toBe("IDENTITY_PENDING")
    expect(slept).toEqual([500, 1000, 1500])
    expect(mockEnv.holders.rows).toHaveLength(1)
    expect(mockEnv.holders.rows[0].internalAccountId).toBeUndefined()

    // Issue before the account exists waits too, and reserves nothing.
    expect(await issueVirtualCard(ACCOUNT)).toBeInstanceOf(GridNotReadyError)
    expect(mockEnv.cards.rows).toHaveLength(0)
    expect(callsOf(fake, "createCard")).toHaveLength(0)

    fake.releaseAccounts()
    const later = ok(await getVirtualCardState(ACCOUNT))
    expect(later.step).toBe("READY")
    const holder = mockEnv.holders.rows[0]
    expect(holder.internalAccountId).toBe(await usdIdOf(fake, holder.customerId))

    const issued = ok(await issueVirtualCard(ACCOUNT))
    expect(issued.step).toBe("ACTIVE")
    const funded = ok(await testAddMoney({ account: ACCOUNT, amountCents: 700 }))
    expect(funded.balance?.availableCents).toBe(700)
    expect(callsOf(fake, "createCustomer")).toHaveLength(1)
  })

  it("a retry after a half-done first attempt adopts the existing customer", async () => {
    const fake = setup()
    fake.refuseRepeatCreate()
    const { sleep } = recordSleeps()
    jest
      .spyOn(mockEnv.holders, "createCardholder")
      .mockResolvedValueOnce(new Error("database unavailable"))

    expect(await startWith(sleep)).toBeInstanceOf(Error)
    expect(mockEnv.holders.rows).toHaveLength(0)
    const first = ok(await fake.listCustomersByPlatformId(ACCOUNT.id)).data
    expect(first).toHaveLength(1)

    const state = ok(await startWith(sleep))
    expect(state.step).toBe("READY")
    const created = callsOf(fake, "createCustomer")
    expect(created).toHaveLength(2)
    expect(created[1].args[1]).toBe(created[0].args[1])
    expect(mockEnv.holders.rows).toHaveLength(1)
    expect(mockEnv.holders.rows[0].customerId).toBe(first[0].id)
    expect(ok(await issueVirtualCard(ACCOUNT)).step).toBe("ACTIVE")
  })

  it("a 409 with no matching customer is an error and saves nothing", async () => {
    const fake = setup()
    const { sleep } = recordSleeps()
    jest
      .spyOn(fake, "createCustomer")
      .mockResolvedValueOnce(
        new GridApiError({ status: 409, code: "CONFLICT", reason: "exists" }),
      )

    const result = await startWith(sleep)
    expect(result).toBeInstanceOf(GridUnavailableError)
    expect(callsOf(fake, "listCustomersByPlatformId")).toHaveLength(1)
    expect(mockEnv.holders.rows).toHaveLength(0)
  })

  it("never adopts a customer filed under another id, nor one of two matches", async () => {
    const fake = setup()
    const { sleep } = recordSleeps()
    const other = { ...ACCOUNT, id: "acct-10" } as unknown as Account
    ok(await startWith(sleep, other))
    const stranger = ok(await fake.listCustomersByPlatformId("acct-10")).data[0]
    const conflict = () =>
      new GridApiError({ status: 409, code: "CONFLICT", reason: "exists" })
    jest
      .spyOn(fake, "createCustomer")
      .mockResolvedValueOnce(conflict())
      .mockResolvedValueOnce(conflict())
    jest
      .spyOn(fake, "listCustomersByPlatformId")
      .mockResolvedValueOnce({ data: [stranger], hasMore: false })
      .mockResolvedValueOnce({
        data: [
          { ...stranger, platformCustomerId: ACCOUNT.id },
          { ...stranger, id: "Customer:other", platformCustomerId: ACCOUNT.id },
        ],
        hasMore: false,
      })

    expect(await startWith(sleep)).toBeInstanceOf(GridUnavailableError)
    expect(await startWith(sleep)).toBeInstanceOf(GridUnavailableError)
    expect(mockEnv.holders.rows.map((row) => row.accountId)).toEqual(["acct-10"])
  })

  it("state read without the dollar account: not-ready waits, a 401 is the error it is", async () => {
    const fake = setup()
    fake.delayAccounts(Infinity)
    const { sleep } = recordSleeps()
    ok(await startWith(sleep))

    expect(ok(await getVirtualCardState(ACCOUNT)).step).toBe("IDENTITY_PENDING")

    jest
      .spyOn(fake, "listInternalAccounts")
      .mockResolvedValueOnce(
        new GridApiError({ status: 401, code: "UNAUTHORIZED", reason: "bad key" }),
      )
    const failed = await getVirtualCardState(ACCOUNT)
    expect(failed).toBeInstanceOf(GridApiError)
    expect((failed as GridApiError).status).toBe(401)
  })

  it("state read: a row older than the wait with no dollar account is unavailable", async () => {
    const fake = setup()
    fake.delayAccounts(Infinity)
    const { sleep } = recordSleeps()
    ok(await startWith(sleep))
    mockEnv.holders.rows[0].createdAt = new Date(
      Date.now() - DOLLAR_ACCOUNT_WAIT_MS - 1000,
    )

    expect(await getVirtualCardState(ACCOUNT)).toBeInstanceOf(GridUnavailableError)

    // Once the account exists the same old row is READY.
    fake.releaseAccounts()
    expect(ok(await getVirtualCardState(ACCOUNT)).step).toBe("READY")
  })

  it("two writes of the dollar account keep the first; the later reader gets the stored id", async () => {
    const fake = setup()
    fake.delayAccounts(Infinity)
    const { sleep } = recordSleeps()
    ok(await startWith(sleep))
    const stale = { ...mockEnv.holders.rows[0] }
    const holder = mockEnv.holders.rows[0]

    ok(
      await mockEnv.holders.setCardholderDollarAccount(
        holder.customerId,
        "Account:first",
      ),
    )
    fake.releaseAccounts()
    expect(ok(await dollarAccountIdOf(stale))).toBe("Account:first")
    expect(mockEnv.holders.rows[0].internalAccountId).toBe("Account:first")
  })

  it("an adopted customer keeps the first attempt's consent record", async () => {
    const fake = setup()
    fake.refuseRepeatCreate()
    const { sleep } = recordSleeps()
    jest
      .spyOn(mockEnv.holders, "createCardholder")
      .mockResolvedValueOnce(new Error("database unavailable"))
    expect(await startWith(sleep)).toBeInstanceOf(Error)
    const first = ok(await fake.listCustomersByPlatformId(ACCOUNT.id)).data[0]

    ok(
      await startVirtualCard({
        account: ACCOUNT,
        legalName: LEGAL_NAME,
        termsVersion: await termsVersion(),
        acceptTerms: true,
        ip: "198.51.100.9",
        sleep,
      }),
    )
    const consents = mockEnv.holders.rows[0].consents
    expect(consents).toHaveLength(first.agreementConsents.length)
    expect(consents.map((c) => c.ipAddress)).toEqual(
      first.agreementConsents.map((c) => c.ipAddress),
    )
    expect(consents.every((c) => c.ipAddress === IP)).toBe(true)
    expect(consents.map((c) => c.acceptedAt.toISOString())).toEqual(
      first.agreementConsents.map((c) => new Date(c.acceptedAt).toISOString()),
    )
  })
})

describe("starting a card below the card level", () => {
  it.each([
    ["level zero", 0],
    ["no stored level", undefined],
  ])("is refused with %s", async (_, level) => {
    const result = await startVirtualCard({
      account: { ...ACCOUNT, level } as unknown as Account,
      legalName: LEGAL_NAME,
      termsVersion: await termsVersion(),
      acceptTerms: true,
      ip: IP,
    })
    expect(result).toBeInstanceOf(GridNotReadyError)
    expect((result as Error).message).toBe("The account level is too low")
  })
})

describe("purchase history pages (ENG-927)", () => {
  const OTHER = {
    id: "acct-2",
    level: 2,
    kratosUserId: "kratos-2",
  } as unknown as Account

  const startFor = async (account: Account) =>
    startVirtualCard({
      account,
      legalName: LEGAL_NAME,
      termsVersion: await termsVersion(),
      acceptTerms: true,
      ip: IP,
    })

  const cardWithPurchases = async (account: Account, count: number) => {
    ok(await startFor(account))
    ok(await issueVirtualCard(account))
    ok(await testAddMoney({ account, amountCents: 10000 }))
    for (let i = 0; i < count; i++) {
      clockMs += 1000
      ok(await testPurchase({ account, amountCents: 100 + i, merchant: "COFFEE" }))
    }
  }

  const listCalls = (fake: FakeGrid) =>
    callsOf(fake, "listCardTransactions").map(
      (call) => call.args[0] as { cardId: string; limit: number; cursor?: string },
    )

  it("pages through the whole history, newest first, until there is no next cursor", async () => {
    const fake = setup()
    await cardWithPurchases(ACCOUNT, 5)
    const cardId = mockEnv.cards.rows[0].cardId

    const first = ok(await listVirtualCardPurchases({ account: ACCOUNT, first: 2 }))
    expect(first.purchases.map((p) => p.amountCents)).toEqual([104, 103])
    expect(first.purchases[0]).toMatchObject({
      merchant: "Blue Mountain Coffee",
      currency: "USD",
      isCredit: false,
      status: "PENDING",
    })
    expect(first.nextCursor).toEqual(expect.any(String))

    const second = ok(
      await listVirtualCardPurchases({
        account: ACCOUNT,
        first: 2,
        after: first.nextCursor,
      }),
    )
    expect(second.purchases.map((p) => p.amountCents)).toEqual([102, 101])
    expect(second.nextCursor).toEqual(expect.any(String))

    const last = ok(
      await listVirtualCardPurchases({
        account: ACCOUNT,
        first: 2,
        after: second.nextCursor,
      }),
    )
    expect(last.purchases.map((p) => p.amountCents)).toEqual([100])
    expect(last.nextCursor).toBeUndefined()

    expect(listCalls(fake).slice(-3)).toEqual([
      { cardId, limit: 2 },
      { cardId, limit: 2, cursor: first.nextCursor },
      { cardId, limit: 2, cursor: second.nextCursor },
    ])
  })

  it("reads 20 by default and a short history fits one page with no cursor", async () => {
    const fake = setup()
    await cardWithPurchases(ACCOUNT, 3)

    const page = ok(await listVirtualCardPurchases({ account: ACCOUNT }))
    expect(page.purchases).toHaveLength(3)
    expect(page).not.toHaveProperty("nextCursor")
    expect(listCalls(fake).pop()?.limit).toBe(20)
  })

  it("keeps the page size between 1 and 50 and the cursor short", async () => {
    const fake = setup()
    await cardWithPurchases(ACCOUNT, 1)
    const before = listCalls(fake).length

    for (const first of [0, -1, 51, 1000, 1.5, Number.NaN]) {
      expect(await listVirtualCardPurchases({ account: ACCOUNT, first })).toBeInstanceOf(
        GridInvalidInputError,
      )
    }
    for (const after of ["", "x".repeat(PURCHASE_CURSOR_MAX_LENGTH + 1)]) {
      expect(await listVirtualCardPurchases({ account: ACCOUNT, after })).toBeInstanceOf(
        GridInvalidInputError,
      )
    }
    expect(listCalls(fake)).toHaveLength(before)

    const smallest = ok(await listVirtualCardPurchases({ account: ACCOUNT, first: 1 }))
    expect(smallest.purchases).toHaveLength(1)
    const largest = ok(await listVirtualCardPurchases({ account: ACCOUNT, first: 50 }))
    expect(largest.purchases).toHaveLength(1)
    const longest = "x".repeat(PURCHASE_CURSOR_MAX_LENGTH)
    ok(await listVirtualCardPurchases({ account: ACCOUNT, after: longest }))
    expect(
      listCalls(fake)
        .map((call) => call.limit)
        .slice(-3),
    ).toEqual([1, 50, 20])
  })

  it("no cardholder, no approved identity, or no issued card yet is an empty page", async () => {
    const fake = setup()
    expect(ok(await listVirtualCardPurchases({ account: ACCOUNT }))).toEqual({
      purchases: [],
    })

    ok(await start())
    expect(ok(await listVirtualCardPurchases({ account: ACCOUNT }))).toEqual({
      purchases: [],
    })

    mockEnv.holders.rows[0].kycStatus = "PENDING"
    expect(ok(await listVirtualCardPurchases({ account: ACCOUNT }))).toEqual({
      purchases: [],
    })
    expect(callsOf(fake, "listCardTransactions")).toHaveLength(0)
  })

  it("the feature off answers an empty page, as the state read answers OFF", async () => {
    const fake = setup()
    await cardWithPurchases(ACCOUNT, 2)
    const before = listCalls(fake).length

    mockConfig.enabled = false
    expect(ok(await getVirtualCardState(ACCOUNT)).step).toBe("OFF")
    expect(ok(await listVirtualCardPurchases({ account: ACCOUNT }))).toEqual({
      purchases: [],
    })
    expect(listCalls(fake)).toHaveLength(before)
  })

  it("an account below the card level gets no card, so an empty page, as the state read shows no purchases", async () => {
    const fake = setup()
    mockConfig.minAccountLevel = 3
    expect(await start()).toBeInstanceOf(GridNotReadyError)

    expect(ok(await getVirtualCardState(ACCOUNT)).purchases).toEqual([])
    expect(ok(await listVirtualCardPurchases({ account: ACCOUNT }))).toEqual({
      purchases: [],
    })
    expect(callsOf(fake, "listCardTransactions")).toHaveLength(0)
  })

  it("another account never reads this card, even with its cursor", async () => {
    const fake = setup()
    await cardWithPurchases(ACCOUNT, 3)
    const mine = mockEnv.cards.rows[0].cardId
    const page = ok(await listVirtualCardPurchases({ account: ACCOUNT, first: 1 }))
    const before = listCalls(fake).length

    // No card of its own: an empty page and no provider read at all.
    expect(
      ok(await listVirtualCardPurchases({ account: OTHER, after: page.nextCursor })),
    ).toEqual({ purchases: [] })
    expect(listCalls(fake)).toHaveLength(before)

    // With its own card, every read names its own card only.
    await cardWithPurchases(OTHER, 1)
    const theirs = mockEnv.cards.rows.find((row) => row.cardId !== mine)?.cardId
    expect(theirs).toBeDefined()
    const own = ok(await listVirtualCardPurchases({ account: OTHER }))
    expect(own.purchases.map((p) => p.amountCents)).toEqual([100])
    ok(await listVirtualCardPurchases({ account: OTHER, after: page.nextCursor }))
    const otherReads = listCalls(fake).slice(before)
    expect(otherReads.length).toBeGreaterThan(0)
    for (const call of otherReads) expect(call.cardId).toBe(theirs)
  })

  it("a row naming another card fails the whole page, even when the provider lets a cursor win", async () => {
    const fake = setup()
    await cardWithPurchases(ACCOUNT, 3)
    const mine = mockEnv.cards.rows[0].cardId
    if (typeof mine !== "string") throw new Error("the card has no id")
    const page = ok(await listVirtualCardPurchases({ account: ACCOUNT, first: 1 }))
    await cardWithPurchases(OTHER, 1)
    const theirs = mockEnv.cards.rows.find((row) => row.cardId !== mine)?.cardId

    // The provider this guards against: a cursor carries its own card filter and beats the
    // card id the server sends.
    mockEnv.api = {
      ...fake,
      listCardTransactions: async (
        args: Parameters<GridApi["listCardTransactions"]>[0],
      ) =>
        fake.listCardTransactions(
          args.cursor === undefined ? args : { ...args, cardId: mine },
        ),
    }
    const logged = jest
      .spyOn(virtualCardLogger, "error")
      .mockImplementation(() => undefined)
    try {
      const replayed = await listVirtualCardPurchases({
        account: OTHER,
        after: page.nextCursor,
      })
      expect(replayed).toBeInstanceOf(GridUnavailableError)
      expect(replayed).not.toHaveProperty("purchases")
      expect(logged).toHaveBeenCalledTimes(1)
      expect(logged).toHaveBeenCalledWith(
        { outcome: "history-foreign-card-row" },
        "virtual card",
      )

      // One foreign row among the caller's own still refuses the page: no partial page.
      mockEnv.api = {
        ...fake,
        listCardTransactions: async (
          args: Parameters<GridApi["listCardTransactions"]>[0],
        ) => {
          const own = await fake.listCardTransactions(args)
          const foreign = await fake.listCardTransactions({ ...args, cardId: mine })
          if (own instanceof Error || foreign instanceof Error) return own
          return { ...own, data: [...own.data, foreign.data[0]] }
        },
      }
      expect(await listVirtualCardPurchases({ account: OTHER })).toBeInstanceOf(
        GridUnavailableError,
      )
      expect(logged).toHaveBeenCalledTimes(2)
    } finally {
      logged.mockRestore()
    }

    // Each account's own walk is untouched by the check.
    mockEnv.api = fake
    const first = ok(await listVirtualCardPurchases({ account: ACCOUNT, first: 2 }))
    expect(first.purchases.map((p) => p.amountCents)).toEqual([102, 101])
    const second = ok(
      await listVirtualCardPurchases({
        account: ACCOUNT,
        first: 2,
        after: first.nextCursor,
      }),
    )
    expect(second.purchases.map((p) => p.amountCents)).toEqual([100])
    expect(second.nextCursor).toBeUndefined()
    expect(theirs).toBeDefined()
    expect(
      ok(await listVirtualCardPurchases({ account: OTHER })).purchases.map(
        (p) => p.amountCents,
      ),
    ).toEqual([100])
  })

  it("a provider failure is returned, for the resolver to map as the state read's errors", async () => {
    const fake = setup()
    await cardWithPurchases(ACCOUNT, 1)
    mockEnv.api = {
      ...fake,
      listCardTransactions: async () => new GridUnavailableError("down"),
    }
    expect(await listVirtualCardPurchases({ account: ACCOUNT })).toBeInstanceOf(
      GridUnavailableError,
    )
  })
})
