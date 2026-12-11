import {
  createIdentityLink,
  currentTerms,
  freezeVirtualCard,
  getVirtualCardState,
  issueVirtualCard,
  revealVirtualCard,
  startVirtualCard,
  testAddMoney,
  testPurchase,
} from "@app/virtual-card"
import { GridApi } from "@services/grid/api"
import { GridCustomer } from "@services/grid/types"

import { FakeGrid, createFakeGrid } from "../../services/grid/fake-grid"

import {
  MemoryCardholders,
  MemoryIssueStore,
  createMemoryCardholders,
  createMemoryIssueStore,
} from "./memory-issue-store"

// Every logger call made while the flows run, through any child logger. The array lives in
// the mock (some config modules log at import, before this file's own bindings exist).
jest.mock("@services/logger", () => {
  const calls: unknown[][] = []
  const recorder: Record<string, unknown> = { calls }
  for (const level of ["trace", "debug", "info", "warn", "error", "fatal"]) {
    recorder[level] = (...args: unknown[]) => {
      calls.push([level, ...args])
    }
  }
  recorder.child = () => recorder
  return { baseLogger: recorder }
})

const logCalls = (): unknown[][] =>
  (jest.requireMock("@services/logger") as { baseLogger: { calls: unknown[][] } })
    .baseLogger.calls

const mockConfig = {
  enabled: true,
  sandboxTools: true,
  minAccountLevel: 1,
  agreementTypes: [
    "LIGHTSPARK_END_USER_TERMS",
    "LIGHTSPARK_E_SIGN_CONSENT",
    "LIGHTSPARK_PRIVACY_POLICY",
  ],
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

const mockEnv = {} as {
  api: GridApi & FakeGrid
  cards: MemoryIssueStore
  holders: MemoryCardholders
  verified: boolean
}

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
    getIdentity: async () => ({
      id: "kratos-1",
      email: "holder.secret@getflash.io",
      emailVerified: mockEnv.verified,
    }),
  }),
}))

jest.mock("@services/mongoose/grid-cardholders", () => ({
  createCardholder: (...args: never[]) =>
    mockEnv.holders.createCardholder(...(args as [never])),
  findCardholderByAccountId: (id: string) =>
    mockEnv.holders.findCardholderByAccountId(id),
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
    findLiveCardByAccountId: (id: string) => mockEnv.cards.findLiveCardByAccountId(id),
    attachCardId: (...args: never[]) =>
      mockEnv.cards.attachCardId(...(args as [never, never])),
    applyCardUpdate: (...args: never[]) =>
      mockEnv.cards.applyCardUpdate(...(args as [never, never])),
  }
})

const LEGAL_NAME = "Zebulon Quartermaine"
const IP = "203.0.113.199"
const ACCOUNT = {
  id: "acct-log",
  level: 2,
  kratosUserId: "kratos-1",
} as unknown as Account

const ok = <T>(value: T): Exclude<T, Error> => {
  if (value instanceof Error) throw value
  return value as Exclude<T, Error>
}

it("no flow logs the legal name, the email, the IP, a URL, an identifier or a body", async () => {
  logCalls().length = 0
  const fake = createFakeGrid({ now: () => new Date("2026-12-11T12:00:00.000Z") })
  mockEnv.api = fake
  mockEnv.cards = createMemoryIssueStore()
  mockEnv.holders = createMemoryCardholders()

  // Every flow, the error paths included.
  for (const verified of [true, false]) {
    mockEnv.verified = verified
    const accountId = `acct-log-${verified}`
    const account = { ...ACCOUNT, id: accountId } as unknown as Account
    const version = ok(await currentTerms(fake)).version
    ok(await getVirtualCardState(account))
    await startVirtualCard({
      account,
      legalName: LEGAL_NAME,
      termsVersion: "stale",
      acceptTerms: true,
      ip: IP,
    })
    ok(
      await startVirtualCard({
        account,
        legalName: LEGAL_NAME,
        termsVersion: version,
        acceptTerms: true,
        ip: IP,
      }),
    )
    fake.failNextCreateCardAfterCommit()
    await issueVirtualCard(account)
    ok(await issueVirtualCard(account))
    await issueVirtualCard(account)
    ok(await revealVirtualCard(account))
    ok(await testAddMoney({ account, amountCents: 5000 }))
    ok(await testPurchase({ account, amountCents: 450, merchant: "COFFEE" }))
    ok(await freezeVirtualCard({ account, frozen: true }))
    ok(await freezeVirtualCard({ account, frozen: true }))
    ok(await testPurchase({ account, amountCents: 450, merchant: "GROCERIES" }))
    ok(await freezeVirtualCard({ account, frozen: false }))
    ok(await getVirtualCardState(account))
  }

  // The identity link, for a cardholder on HOLD.
  const holder = mockEnv.holders.rows[1]
  expect(holder.accountId).toBe("acct-log-false")
  holder.kycStatus = "HOLD"
  const customer = ok(await fake.getCustomer(holder.customerId))
  mockEnv.api = {
    ...fake,
    getCustomer: async (): Promise<GridCustomer> => ({ ...customer, kycStatus: "HOLD" }),
  }
  const link = ok(
    await createIdentityLink({ ...ACCOUNT, id: holder.accountId } as Account),
  )
  const reveal = ok(
    await revealVirtualCard({ ...ACCOUNT, id: "acct-log-true" } as Account),
  )
  mockEnv.api = fake
  ok(await getVirtualCardState({ ...ACCOUNT, id: "acct-log-true" } as Account))

  expect(logCalls().length).toBeGreaterThan(0)
  const logged = JSON.stringify(logCalls())
  for (const forbidden of [
    LEGAL_NAME,
    "Zebulon",
    "holder.secret@getflash.io",
    "card-acct-log",
    IP,
    reveal.url,
    "data:text",
    "4111",
    link.url,
    "kyc.test",
    "123-45-6789",
    "1990-01-15",
    "100 Test Street",
    "33101",
    "agreementConsents",
    "fullName",
    "panEmbedUrl",
    "ipAddress",
  ]) {
    expect(logged).not.toContain(forbidden)
  }
})
