import { generateKeyPairSync, sign } from "crypto"

import {
  currentTerms,
  freezeVirtualCard,
  getVirtualCardState,
  issueVirtualCard,
  startVirtualCard,
  testAddMoney,
  testPurchase,
} from "@app/virtual-card"
import { GridApi } from "@services/grid/api"
import { GridCardStatus, GridWebhookEnvelope } from "@services/grid/types"
import { handleGridWebhook } from "@services/grid/webhook/router"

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

const keys = generateKeyPairSync("ec", { namedCurve: "P-256" })
const PUBLIC_PEM = keys.publicKey.export({ type: "spki", format: "pem" }).toString()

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
  webhook: { publicKey: PUBLIC_PEM },
}

type MockEnv = {
  api: GridApi & FakeGrid
  cards: MemoryIssueStore
  holders: MemoryCardholders
  getIdentity: (id: string) => Promise<unknown>
}

const mockEnv = {} as MockEnv
const mockSendOutcome = jest.fn()
const mockEventClaims = new Map<string, "processing" | "done">()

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

jest.mock("@services/mongoose/grid-webhook-events", () => ({
  claimEvent: async ({ eventId }: { eventId: string }) => {
    const state = mockEventClaims.get(eventId)
    if (state === "done") return "done"
    if (state === "processing") return "in-flight"
    mockEventClaims.set(eventId, "processing")
    return "claimed"
  },
  markEventDone: async (eventId: string) => {
    mockEventClaims.set(eventId, "done")
    return true
  },
  releaseEvent: async (eventId: string) => {
    mockEventClaims.delete(eventId)
    return true
  },
}))

jest.mock("@app/notifications/send-outcome-notification", () => ({
  sendOutcomeNotificationBestEffort: (...args: unknown[]) => mockSendOutcome(...args),
}))

const LEGAL_NAME = "Ada Q Cardholder"
const IP = "203.0.113.77"
const ACCOUNT = {
  id: "acct-1",
  level: 2,
  kratosUserId: "kratos-1",
} as unknown as Account

let clockMs = Date.parse("2026-12-11T12:00:00.000Z")
const now = () => new Date(clockMs)

const setup = ({ cardStartsAs }: { cardStartsAs?: GridCardStatus } = {}) => {
  const fake = createFakeGrid({ now, cardStartsAs })
  mockEnv.api = fake
  mockEnv.cards = createMemoryIssueStore()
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

const startFundedCard = async () => {
  const fake = setup()
  const termsVersion = ok(await currentTerms(mockEnv.api)).version
  ok(
    await startVirtualCard({
      account: ACCOUNT,
      legalName: LEGAL_NAME,
      termsVersion,
      acceptTerms: true,
      ip: IP,
    }),
  )
  ok(await issueVirtualCard(ACCOUNT))
  ok(await testAddMoney({ account: ACCOUNT, amountCents: 5000 }))
  fake.takeEvents()
  return fake
}

const signed = (body: GridWebhookEnvelope) => {
  const raw = Buffer.from(JSON.stringify(body), "utf8")
  const s = sign("sha256", raw, { key: keys.privateKey, dsaEncoding: "der" }).toString(
    "base64",
  )
  return { raw, header: JSON.stringify({ v: 1, s }) }
}

const handle = (event: GridWebhookEnvelope) => {
  const { raw, header } = signed(event)
  return handleGridWebhook({ raw, header, now: new Date(clockMs + 60_000) })
}

const purchase = async () =>
  ok(await testPurchase({ account: ACCOUNT, amountCents: 450, merchant: "COFFEE" }))

beforeEach(() => {
  jest.clearAllMocks()
  mockEventClaims.clear()
  mockSendOutcome.mockResolvedValue(undefined)
  mockConfig.enabled = true
  mockConfig.sandboxTools = true
  mockConfig.minAccountLevel = 1
  mockConfig.agreementTypes = [...AGREEMENT_TYPES]
  mockConfig.webhook.publicKey = PUBLIC_PEM
  clockMs += 60_000
})

describe("virtual card webhook event flow", () => {
  it("one test purchase gives one event and one push", async () => {
    const fake = await startFundedCard()

    await purchase()
    const events = fake.takeEvents()
    expect(events).toHaveLength(1)
    expect(events[0].type).toBe("CARD_TRANSACTION.AUTHORIZED")

    expect(await handle(events[0])).toBe(200)
    expect(mockSendOutcome).toHaveBeenCalledTimes(1)
    expect(mockSendOutcome.mock.calls[0][0]).toMatchObject({
      amountArg: "$4.50",
      extraData: { merchant: "Blue Mountain Coffee" },
    })

    ok(await getVirtualCardState(ACCOUNT))
    expect(fake.takeEvents()).toEqual([])

    expect(await handle(events[0])).toBe(200)
    expect(mockSendOutcome).toHaveBeenCalledTimes(1)
  })

  it("a frozen purchase gives one declined push", async () => {
    const fake = await startFundedCard()

    ok(await freezeVirtualCard({ account: ACCOUNT, frozen: true }))
    const freezeEvents = fake.takeEvents()
    expect(freezeEvents).toHaveLength(1)
    expect(freezeEvents[0].type).toBe("CARD.STATUS_CHANGE")
    expect(await handle(freezeEvents[0])).toBe(200)
    expect(mockSendOutcome).not.toHaveBeenCalled()

    await purchase()
    const events = fake.takeEvents()
    expect(events).toHaveLength(1)
    expect(events[0].type).toBe("CARD_TRANSACTION.DECLINED")

    expect(await handle(events[0])).toBe(200)
    expect(mockSendOutcome).toHaveBeenCalledTimes(1)
    expect(mockSendOutcome.mock.calls[0][0]).toMatchObject({
      phraseBase: "notification.virtualCard.declined",
      extraData: { merchant: "Blue Mountain Coffee" },
    })
  })

  it("handling an event never calls the fake's write methods", async () => {
    const fake = await startFundedCard()
    await purchase()
    ok(await freezeVirtualCard({ account: ACCOUNT, frozen: true }))
    await purchase()

    const events = fake.takeEvents()
    expect(events.map((event) => event.type)).toEqual([
      "CARD_TRANSACTION.AUTHORIZED",
      "CARD.STATUS_CHANGE",
      "CARD_TRANSACTION.DECLINED",
    ])
    const kycEvent: GridWebhookEnvelope = {
      id: "Webhook:00000000-0000-0000-0000-000000000900",
      type: "CUSTOMER.KYC_STATUS_CHANGED",
      timestamp: new Date(clockMs).toISOString(),
      data: { id: mockEnv.holders.rows[0].customerId, kycStatus: "PENDING" },
    }

    const before = fake.calls.length
    for (const event of [...events, kycEvent]) {
      expect(await handle(event)).toBe(200)
    }

    const during = fake.calls.slice(before).map((call) => call.method)
    for (const method of [
      "createCustomer",
      "createCard",
      "updateCardStatus",
      "fundInternalAccount",
      "simulateAuthorization",
    ]) {
      expect(during).not.toContain(method)
    }
    expect(during).toEqual(["getCustomer"])
  })
})
