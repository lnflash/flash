const mockGetVirtualCardState = jest.fn()
const mockStartVirtualCard = jest.fn()
const mockCreateIdentityLink = jest.fn()
const mockIssueVirtualCard = jest.fn()
const mockRevealVirtualCard = jest.fn()
const mockFreezeVirtualCard = jest.fn()
const mockLoadVirtualCard = jest.fn()
const mockTestAddMoney = jest.fn()
const mockTestPurchase = jest.fn()
const mockListVirtualCardPurchases = jest.fn()

jest.mock("@app/virtual-card", () => ({
  getVirtualCardState: (...args: unknown[]) => mockGetVirtualCardState(...args),
  startVirtualCard: (...args: unknown[]) => mockStartVirtualCard(...args),
  createIdentityLink: (...args: unknown[]) => mockCreateIdentityLink(...args),
  issueVirtualCard: (...args: unknown[]) => mockIssueVirtualCard(...args),
  revealVirtualCard: (...args: unknown[]) => mockRevealVirtualCard(...args),
  freezeVirtualCard: (...args: unknown[]) => mockFreezeVirtualCard(...args),
  loadVirtualCard: (...args: unknown[]) => mockLoadVirtualCard(...args),
  loadStatusOf: (state: string) => {
    const statuses: Record<string, string> = {
      CREDITED: "DONE",
      REFUNDED: "RETURNED",
      FAILED: "FAILED",
      NEEDS_REVIEW: "CHECKING",
    }
    return statuses[state] ?? "PENDING"
  },
  testAddMoney: (...args: unknown[]) => mockTestAddMoney(...args),
  testPurchase: (...args: unknown[]) => mockTestPurchase(...args),
  listVirtualCardPurchases: (...args: unknown[]) => mockListVirtualCardPurchases(...args),
  PURCHASE_PAGE_DEFAULT: 20,
}))

jest.mock("@services/fygaro/webhook-server/fygaro-settings", () => ({
  getFygaroSettings: async () => undefined,
  getFygaroSettingsForDisplay: async () => undefined,
}))

// Only the card flag matters to this surface. Everything else in the config
// module is the real thing, so the globals query resolves normally.
jest.mock("@config", () => {
  const actual = jest.requireActual<typeof import("@config")>("@config")
  return {
    ...actual,
    GridConfig: { ...actual.GridConfig, enabled: true },
  }
})

import { GridConfig } from "@config"
import { apiKeyScopeForField } from "@domain/api-keys/scope-map"
import {
  CardFrozenError,
  CardLoadBusyError,
  CardLoadNotAllowedError,
  CardLoadNotEnoughCashError,
  CardLoadOffError,
  CardLoadOverLimitError,
  CardLoadTooSmallError,
  GridInvalidInputError,
  GridNotReadyError,
  GridTestOnlyError,
  GridUnavailableError,
} from "@services/grid/errors"
import GlobalsQuery from "@graphql/public/root/query/globals"
import VirtualCardQuery from "@graphql/public/root/query/virtual-card"
import VirtualCardPurchasesQuery from "@graphql/public/root/query/virtual-card-purchases"
import VirtualCardStartMutation from "@graphql/public/root/mutation/virtual-card-start"
import VirtualCardIdentityLinkMutation from "@graphql/public/root/mutation/virtual-card-identity-link"
import VirtualCardIssueMutation from "@graphql/public/root/mutation/virtual-card-issue"
import VirtualCardRevealMutation from "@graphql/public/root/mutation/virtual-card-reveal"
import VirtualCardFreezeMutation from "@graphql/public/root/mutation/virtual-card-freeze"
import VirtualCardLoadMutation from "@graphql/public/root/mutation/virtual-card-load"
import VirtualCardTestAddMoneyMutation from "@graphql/public/root/mutation/virtual-card-test-add-money"
import VirtualCardTestPurchaseMutation from "@graphql/public/root/mutation/virtual-card-test-purchase"
import {
  VirtualCardState,
  VirtualCardTerms,
} from "@graphql/public/types/object/virtual-card"

type Resolved = {
  errors?: Array<{ code?: string; message?: string }>
  state?: unknown
  load?: unknown
  url?: unknown
  expiresAt?: unknown
  virtualCardEnabled?: boolean
}

type Resolve = (
  source: null,
  args: Record<string, unknown>,
  context: Record<string, unknown>,
) => Promise<Resolved>

const ACCOUNT = { id: "account-id" } as never
const IP = "203.0.113.7"
const EXPIRES_AT = new Date("2026-12-11T12:00:00.000Z")

// The app's shape, metadata included: each document carries the provider's own
// document type and served version, which the public type must not expose.
const STATE = {
  step: "READY",
  card: {
    id: "card-id",
    status: "ACTIVE",
    last4: "4242",
    expMonth: 12,
    expYear: 2030,
    brand: "VISA",
  },
  balance: { availableCents: 5000, pendingCents: 0, currency: "USD" },
  purchases: [],
  terms: {
    version: "terms-v1",
    documents: [
      {
        kind: "USER_TERMS",
        url: "https://terms.example.com/user",
        type: "provider_end_user_terms",
        version: "2026-01",
      },
      {
        kind: "E_SIGN",
        url: "https://terms.example.com/e-sign",
        type: "provider_e_sign_consent",
        version: "2026-01",
      },
      {
        kind: "PRIVACY",
        url: "https://terms.example.com/privacy",
        type: "provider_privacy_policy",
        version: "2026-02",
      },
    ],
  },
  testTools: false,
}

const authContext = () => ({ domainAccount: ACCOUNT, ip: IP })

const resolve = (
  field: unknown,
  args: Record<string, unknown> = {},
  context: Record<string, unknown> = authContext(),
) => (field as { resolve: Resolve }).resolve(null, args, context)

const allMocks = [
  mockGetVirtualCardState,
  mockStartVirtualCard,
  mockCreateIdentityLink,
  mockIssueVirtualCard,
  mockRevealVirtualCard,
  mockFreezeVirtualCard,
  mockLoadVirtualCard,
  mockTestAddMoney,
  mockTestPurchase,
  mockListVirtualCardPurchases,
]

const expectOnlyCalled = (called: jest.Mock) => {
  for (const mock of allMocks) {
    if (mock === called) expect(mock).toHaveBeenCalledTimes(1)
    else expect(mock).not.toHaveBeenCalled()
  }
}

const mockGridConfig = GridConfig as unknown as { enabled: boolean }

beforeEach(() => {
  jest.clearAllMocks()
  mockGridConfig.enabled = true
})

describe("globals.virtualCardEnabled", () => {
  it("reflects the instance-wide virtual card flag", async () => {
    const result = await resolve(GlobalsQuery)

    expect(result.virtualCardEnabled).toBe(true)
    expect(result.virtualCardEnabled).toBe(GridConfig.enabled)
    expect(typeof result.virtualCardEnabled).toBe("boolean")
  })

  it("follows the flag when it is switched off", async () => {
    mockGridConfig.enabled = false

    const result = await resolve(GlobalsQuery)

    expect(result.virtualCardEnabled).toBe(false)
  })
})

describe("virtualCard query", () => {
  it("passes the authenticated account to the app and returns its state", async () => {
    mockGetVirtualCardState.mockResolvedValue(STATE)

    const result = await resolve(VirtualCardQuery)

    expectOnlyCalled(mockGetVirtualCardState)
    expect(mockGetVirtualCardState).toHaveBeenCalledWith(ACCOUNT)
    expect(result).toBe(STATE)
  })

  it("throws the mapped error instead of returning an error payload", async () => {
    mockGetVirtualCardState.mockResolvedValue(new GridNotReadyError("not ready"))

    await expect(resolve(VirtualCardQuery)).rejects.toMatchObject({
      message: "The card is not ready yet",
      extensions: { code: "VIRTUAL_CARD_NOT_READY" },
    })
  })
})

describe("virtualCard terms", () => {
  type TermsDocument = { kind: string; url: string }

  const documentsOf = (terms: unknown): TermsDocument[] => {
    const field = VirtualCardTerms.getFields().documents as unknown as {
      resolve: (parent: unknown) => TermsDocument[]
    }
    return field.resolve(terms)
  }

  it("returns the three served documents as kind and url only", async () => {
    mockGetVirtualCardState.mockResolvedValue(STATE)

    const state = (await resolve(VirtualCardQuery)) as unknown as { terms: unknown }
    const documents = documentsOf(state.terms)

    expect(documents).toHaveLength(3)
    expect(documents).toEqual([
      { kind: "USER_TERMS", url: "https://terms.example.com/user" },
      { kind: "E_SIGN", url: "https://terms.example.com/e-sign" },
      { kind: "PRIVACY", url: "https://terms.example.com/privacy" },
    ])
    for (const document of documents) {
      expect(Object.keys(document).sort()).toEqual(["kind", "url"])
    }
  })

  it("never exposes the provider's internal document metadata", async () => {
    mockGetVirtualCardState.mockResolvedValue(STATE)

    const state = (await resolve(VirtualCardQuery)) as unknown as { terms: unknown }
    const serialized = JSON.stringify(documentsOf(state.terms))

    expect(serialized).not.toMatch(/grid|lightspark|bridge/i)
    expect(serialized).not.toContain("provider_")
  })
})

describe("virtualCardStart", () => {
  const input = {
    legalName: "Ada Lovelace",
    termsVersion: "terms-v1",
    acceptTerms: true,
  }

  it("passes the input, the account and the request IP to the app", async () => {
    mockStartVirtualCard.mockResolvedValue(STATE)

    const result = await resolve(VirtualCardStartMutation, { input })

    expectOnlyCalled(mockStartVirtualCard)
    expect(mockStartVirtualCard).toHaveBeenCalledWith({
      account: ACCOUNT,
      legalName: "Ada Lovelace",
      termsVersion: "terms-v1",
      acceptTerms: true,
      ip: IP,
    })
    expect(result).toEqual({ errors: [], state: STATE })
  })

  it("returns the mapped error and no state on failure", async () => {
    mockStartVirtualCard.mockResolvedValue(new GridTestOnlyError("test only"))

    const result = await resolve(VirtualCardStartMutation, { input })

    expect(result.state).toBeUndefined()
    expect(result.errors).toEqual([
      expect.objectContaining({
        code: "VIRTUAL_CARD_TEST_ONLY",
        message: "This is only available in a test environment",
      }),
    ])
  })
})

describe("virtualCardIdentityLink", () => {
  it("returns the link the app built", async () => {
    mockCreateIdentityLink.mockResolvedValue({
      url: "https://example.com/kyc",
      expiresAt: EXPIRES_AT,
    })

    const result = await resolve(VirtualCardIdentityLinkMutation)

    expectOnlyCalled(mockCreateIdentityLink)
    expect(mockCreateIdentityLink).toHaveBeenCalledWith(ACCOUNT)
    expect(result).toEqual({
      errors: [],
      url: "https://example.com/kyc",
      expiresAt: EXPIRES_AT,
    })
  })

  it("returns a payload error when the app fails", async () => {
    mockCreateIdentityLink.mockResolvedValue(new GridNotReadyError("no link"))

    const result = await resolve(VirtualCardIdentityLinkMutation)

    expect(result.url).toBeUndefined()
    expect(result.errors).toEqual([
      expect.objectContaining({ code: "VIRTUAL_CARD_NOT_READY" }),
    ])
  })
})

describe("virtualCardIssue", () => {
  it("returns the issued state", async () => {
    mockIssueVirtualCard.mockResolvedValue(STATE)

    const result = await resolve(VirtualCardIssueMutation)

    expectOnlyCalled(mockIssueVirtualCard)
    expect(mockIssueVirtualCard).toHaveBeenCalledWith(ACCOUNT)
    expect(result).toEqual({ errors: [], state: STATE })
  })

  it("returns a payload error when issuing fails", async () => {
    mockIssueVirtualCard.mockResolvedValue(new GridNotReadyError("not approved"))

    const result = await resolve(VirtualCardIssueMutation)

    expect(result.state).toBeUndefined()
    expect(result.errors).toEqual([
      expect.objectContaining({ code: "VIRTUAL_CARD_NOT_READY" }),
    ])
  })
})

describe("virtualCardReveal", () => {
  it("returns the reveal link and its expiry", async () => {
    mockRevealVirtualCard.mockResolvedValue({
      url: "https://example.com/reveal",
      expiresAt: EXPIRES_AT,
    })

    const result = await resolve(VirtualCardRevealMutation)

    expectOnlyCalled(mockRevealVirtualCard)
    expect(mockRevealVirtualCard).toHaveBeenCalledWith(ACCOUNT)
    expect(result).toEqual({
      errors: [],
      url: "https://example.com/reveal",
      expiresAt: EXPIRES_AT,
    })
  })

  it("returns a payload error when the card cannot be revealed", async () => {
    mockRevealVirtualCard.mockResolvedValue(new GridNotReadyError("no card"))

    const result = await resolve(VirtualCardRevealMutation)

    expect(result.url).toBeUndefined()
    expect(result.errors).toEqual([
      expect.objectContaining({ code: "VIRTUAL_CARD_NOT_READY" }),
    ])
  })
})

describe("virtualCardFreeze", () => {
  it("passes the requested frozen state to the app", async () => {
    mockFreezeVirtualCard.mockResolvedValue(STATE)

    const result = await resolve(VirtualCardFreezeMutation, { input: { frozen: true } })

    expectOnlyCalled(mockFreezeVirtualCard)
    expect(mockFreezeVirtualCard).toHaveBeenCalledWith({ account: ACCOUNT, frozen: true })
    expect(result).toEqual({ errors: [], state: STATE })
  })

  it("returns a payload error when the status change fails", async () => {
    mockFreezeVirtualCard.mockResolvedValue(new GridNotReadyError("no card"))

    const result = await resolve(VirtualCardFreezeMutation, { input: { frozen: false } })

    expect(result.state).toBeUndefined()
    expect(result.errors).toEqual([
      expect.objectContaining({ code: "VIRTUAL_CARD_NOT_READY" }),
    ])
  })
})

describe("virtualCardLoad", () => {
  const input = { amountCents: 2500, clientKey: "load-key-1234" }
  const RECORD = {
    loadId: "load-1",
    amountCents: 2500,
    state: "CREDITED",
    createdAt: EXPIRES_AT,
  }
  const LOAD = {
    id: "load-1",
    amountCents: 2500,
    status: "DONE",
    createdAt: EXPIRES_AT,
  }

  it("passes the amount and client key to the app and returns the load", async () => {
    mockLoadVirtualCard.mockResolvedValue({ load: RECORD, state: STATE })

    const result = await resolve(VirtualCardLoadMutation, { input })

    expectOnlyCalled(mockLoadVirtualCard)
    expect(mockLoadVirtualCard).toHaveBeenCalledWith({
      account: ACCOUNT,
      amountCents: 2500,
      clientKey: "load-key-1234",
    })
    expect(result).toEqual({ errors: [], load: LOAD, state: STATE })
  })

  it("leaves the state out when the app could not build it", async () => {
    mockLoadVirtualCard.mockResolvedValue({ load: RECORD })

    const result = await resolve(VirtualCardLoadMutation, { input })

    expect(result.load).toEqual(LOAD)
    expect(result.state).toBeUndefined()
    expect(result.errors).toEqual([])
  })

  const loadErrors: Array<[Error, string]> = [
    [new CardLoadOffError("off"), "VIRTUAL_CARD_LOAD_OFF"],
    [new CardLoadNotAllowedError("not allowed"), "VIRTUAL_CARD_LOAD_NOT_ALLOWED"],
    [new CardLoadTooSmallError("too small"), "VIRTUAL_CARD_LOAD_TOO_SMALL"],
    [new CardLoadOverLimitError("over", 100), "VIRTUAL_CARD_LOAD_OVER_LIMIT"],
    [new CardLoadNotEnoughCashError("no cash"), "VIRTUAL_CARD_LOAD_NOT_ENOUGH_CASH"],
    [new CardFrozenError("frozen"), "VIRTUAL_CARD_FROZEN"],
    [new CardLoadBusyError("busy"), "VIRTUAL_CARD_LOAD_BUSY"],
  ]

  it.each(loadErrors)("maps %p to its code %s", async (error, code) => {
    mockLoadVirtualCard.mockResolvedValue(error)

    const result = await resolve(VirtualCardLoadMutation, { input })

    expect(result.load).toBeUndefined()
    expect(result.state).toBeUndefined()
    expect(result.errors).toEqual([expect.objectContaining({ code })])
  })
})

describe("VirtualCardState load fields", () => {
  const stateFields = () =>
    VirtualCardState.getFields() as unknown as Record<
      string,
      { resolve: (parent: unknown) => unknown }
    >

  const LOAD_LIMITS = {
    enabled: true,
    minCents: 100,
    maxCents: 500,
    leftTodayCents: 300,
    cashCents: 900,
  }
  const LAST_LOAD = {
    id: "load-2",
    amountCents: 200,
    status: "DONE",
    createdAt: EXPIRES_AT,
  }

  it("resolves load limits, the last load and the load history from the state", () => {
    const fields = stateFields()
    const state = {
      loadLimits: LOAD_LIMITS,
      lastLoad: LAST_LOAD,
      loads: [LAST_LOAD],
    }

    expect(fields.loadLimits.resolve(state)).toBe(LOAD_LIMITS)
    expect(fields.lastLoad.resolve(state)).toBe(LAST_LOAD)
    expect(fields.loads.resolve(state)).toEqual([LAST_LOAD])
  })

  it("returns null and an empty list when the load fields are absent", () => {
    const fields = stateFields()

    expect(fields.loadLimits.resolve({})).toBeNull()
    expect(fields.lastLoad.resolve({})).toBeNull()
    expect(fields.loads.resolve({})).toEqual([])
  })
})

describe("virtualCardTestAddMoney", () => {
  it("passes the amount to the app", async () => {
    mockTestAddMoney.mockResolvedValue(STATE)

    const result = await resolve(VirtualCardTestAddMoneyMutation, {
      input: { amountCents: 2500 },
    })

    expectOnlyCalled(mockTestAddMoney)
    expect(mockTestAddMoney).toHaveBeenCalledWith({ account: ACCOUNT, amountCents: 2500 })
    expect(result).toEqual({ errors: [], state: STATE })
  })

  it("returns a payload error outside a test environment", async () => {
    mockTestAddMoney.mockResolvedValue(new GridTestOnlyError("off"))

    const result = await resolve(VirtualCardTestAddMoneyMutation, {
      input: { amountCents: 2500 },
    })

    expect(result.state).toBeUndefined()
    expect(result.errors).toEqual([
      expect.objectContaining({ code: "VIRTUAL_CARD_TEST_ONLY" }),
    ])
  })
})

describe("virtualCardTestPurchase", () => {
  it("passes the amount and merchant to the app", async () => {
    mockTestPurchase.mockResolvedValue(STATE)

    const result = await resolve(VirtualCardTestPurchaseMutation, {
      input: { amountCents: 900, merchant: "COFFEE" },
    })

    expectOnlyCalled(mockTestPurchase)
    expect(mockTestPurchase).toHaveBeenCalledWith({
      account: ACCOUNT,
      amountCents: 900,
      merchant: "COFFEE",
    })
    expect(result).toEqual({ errors: [], state: STATE })
  })

  it("returns a payload error outside a test environment", async () => {
    mockTestPurchase.mockResolvedValue(new GridTestOnlyError("off"))

    const result = await resolve(VirtualCardTestPurchaseMutation, {
      input: { amountCents: 900, merchant: "COFFEE" },
    })

    expect(result.state).toBeUndefined()
    expect(result.errors).toEqual([
      expect.objectContaining({ code: "VIRTUAL_CARD_TEST_ONLY" }),
    ])
  })
})

describe("virtualCardPurchases query", () => {
  const PAGE = {
    purchases: [
      {
        id: "tx-1",
        merchant: "Blue Mountain Coffee",
        amountCents: 450,
        currency: "USD",
        isCredit: false,
        status: "SETTLED",
        createdAt: EXPIRES_AT,
      },
    ],
    nextCursor: "cursor-2",
  }

  it("passes the account, page size and cursor to the app and returns its page", async () => {
    mockListVirtualCardPurchases.mockResolvedValue(PAGE)

    const result = await resolve(VirtualCardPurchasesQuery, {
      first: 5,
      after: "cursor-1",
    })

    expectOnlyCalled(mockListVirtualCardPurchases)
    expect(mockListVirtualCardPurchases).toHaveBeenCalledWith({
      account: ACCOUNT,
      first: 5,
      after: "cursor-1",
    })
    expect(result).toBe(PAGE)
  })

  it("an explicit null page size or cursor reads the first page at the default size", async () => {
    mockListVirtualCardPurchases.mockResolvedValue({ purchases: [] })

    await resolve(VirtualCardPurchasesQuery, { first: null, after: null })

    expect(mockListVirtualCardPurchases).toHaveBeenCalledWith({
      account: ACCOUNT,
      first: 20,
      after: undefined,
    })
  })

  it("declares the page size default and a nullable cursor", () => {
    const field = VirtualCardPurchasesQuery as unknown as {
      args: Record<string, { defaultValue?: unknown }>
    }
    expect(field.args.first.defaultValue).toBe(20)
    expect(field.args.after.defaultValue).toBeUndefined()
  })

  it("throws the mapped error for a page size out of range", async () => {
    mockListVirtualCardPurchases.mockResolvedValue(
      new GridInvalidInputError("The page size is out of range"),
    )

    await expect(resolve(VirtualCardPurchasesQuery, { first: 51 })).rejects.toMatchObject(
      { extensions: { code: "VIRTUAL_CARD_INVALID_INPUT" } },
    )
  })

  it("throws a provider error mapped as the state query maps it", async () => {
    mockListVirtualCardPurchases.mockResolvedValue(new GridUnavailableError("down"))
    mockGetVirtualCardState.mockResolvedValue(new GridUnavailableError("down"))

    const page = await resolve(VirtualCardPurchasesQuery).catch((error) => error)
    const state = await resolve(VirtualCardQuery).catch((error) => error)

    expect(page.extensions.code).toBe(state.extensions.code)
    expect(page.message).toBe(state.message)
  })

  it("is blocked for API keys like the other card fields", () => {
    expect(apiKeyScopeForField.virtualCardPurchases).toBe("BLOCKED")
    expect(apiKeyScopeForField.virtualCard).toBe("BLOCKED")
  })
})
