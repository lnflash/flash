jest.mock("@services/ibex/client", () => ({ __esModule: true, default: {} }))
jest.mock("@services/grid", () => ({
  gridApi: () => mockEnv.api,
  gridSandboxTools: () => mockEnv.api,
}))

// Factories, not automocks: nothing here may reach IBEX, the card provider or Redis.
jest.mock("@services/redis", () => ({ redis: {}, redisPubSub: {}, redisCache: {} }))
jest.mock("@services/lock", () => ({ redlock: jest.fn() }))
jest.mock("@services/mongoose/grid-cardholders", () => ({
  findCardholderByAccountId: async () => mockEnv.cardholder,
  updateCardholderKyc: async () => undefined,
  setCardholderDollarAccount: async () => undefined,
}))
jest.mock("@services/mongoose/grid-cards", () => ({
  findLiveCardByAccountId: async () => mockEnv.card,
  applyCardUpdate: async () => true,
}))
jest.mock("@config", () => ({
  ...jest.requireActual("@config"),
  get GridConfig() {
    return mockConfig
  },
}))

import {
  buildVirtualCardState,
  getVirtualCardState,
  VirtualCardState,
} from "@app/virtual-card/get-state"
import { virtualCardLogger } from "@app/virtual-card/common"
import { CardLoad } from "@app/virtual-card/load/advance"
import { GridUnavailableError } from "@services/grid/errors"
import { GridCardStatus } from "@services/grid/types"
import { IGridCardholderRecord, IGridCardRecord } from "@services/mongoose/schema"

import {
  createLoadHarness,
  LoadHarness,
  testGridConfig,
  USER_ACCOUNT,
} from "./memory-load-store"

type GridApiStub = {
  getCustomer: (customerId: string) => Promise<unknown>
  getCard: (cardId: string) => Promise<unknown>
  listInternalAccounts: (args: { customerId: string }) => Promise<unknown>
  listCardTransactions: (args: { cardId: string; limit: number }) => Promise<unknown>
  fundInternalAccount: (...args: unknown[]) => Promise<unknown>
}

type MockEnv = {
  api: GridApiStub
  cardholder: IGridCardholderRecord | undefined
  card: IGridCardRecord | undefined
}

const mockEnv = {} as MockEnv
const mockConfig = testGridConfig()

beforeEach(() => {
  Object.assign(mockConfig, testGridConfig())
})

const down = async () => new GridUnavailableError("provider read failed")

type SetupOptions = {
  status?: GridCardStatus
  kycStatus?: string
  hasCard?: boolean
}

const setup = ({
  status = "ACTIVE",
  kycStatus = "APPROVED",
  hasCard = true,
}: SetupOptions = {}): LoadHarness => {
  Object.assign(mockConfig, testGridConfig())
  const h = createLoadHarness()
  mockEnv.api = {
    getCustomer: down,
    getCard: down,
    listInternalAccounts: down,
    listCardTransactions: down,
    fundInternalAccount: async () => ({ id: "funded" }),
  }
  mockEnv.cardholder = {
    accountId: USER_ACCOUNT,
    customerId: "customer-1",
    kycStatus,
    internalAccountId: "InternalAccount:usd-1",
    createdAt: h.clock.now,
  } as unknown as IGridCardholderRecord
  mockEnv.card =
    hasCard && kycStatus === "APPROVED"
      ? ({
          accountId: USER_ACCOUNT,
          cardId: "card-1",
          issueKey: "issue-1",
          status,
          live: true,
          last4: "1111",
          createdAt: h.clock.now,
        } as unknown as IGridCardRecord)
      : undefined
  return h
}

const build = (h: LoadHarness) =>
  buildVirtualCardState(h.account, {
    cashLeg: h.ibex,
    loads: h.store,
    now: () => h.clock.now,
  })

const okState = async (h: LoadHarness): Promise<VirtualCardState> => {
  const state = await build(h)
  if (state instanceof Error) throw state
  return state
}

let loadCounter = 0

const insertLoad = async (
  h: LoadHarness,
  over: Partial<CardLoad> = {},
): Promise<CardLoad> => {
  loadCounter += 1
  const at = h.clock.now
  const row: CardLoad = {
    loadId: `load-${loadCounter}`,
    accountId: USER_ACCOUNT,
    clientKey: `client-key-${loadCounter}`,
    amountCents: 100,
    currency: "USD",
    route: "usdt",
    state: "CREDITED",
    open: false,
    version: 0,
    createdAt: at,
    updatedAt: at,
    ...over,
  }
  const stored = await h.store.insert(row)
  if (stored instanceof Error) throw stored
  return stored
}

const moment = (iso: string) => {
  const date = new Date(iso)
  return { createdAt: date, updatedAt: date }
}

const closedGates: [string, () => void][] = [
  [
    "loading is switched off",
    () => {
      mockConfig.load.enabled = false
    },
  ],
  [
    "the account is off the allowlist",
    () => {
      mockConfig.load.allowedAccountIds = []
    },
  ],
  [
    "no rail is configured",
    () => {
      mockConfig.load.rail = "none"
    },
  ],
]

describe("buildVirtualCardState load fields", () => {
  it.each(["ACTIVE", "FROZEN"] as const)(
    "carries the limits, the last load and the history on %s",
    async (status) => {
      const h = setup({ status })
      const row = await insertLoad(h, {
        amountCents: 300,
        ...moment("2026-12-11T11:55:00.000Z"),
      })
      const state = await okState(h)
      expect(state.step).toBe(status)
      expect(state.loadLimits).toEqual({
        enabled: true,
        minCents: 100,
        maxCents: 500,
        leftTodayCents: 700,
        cashCents: 2000,
      })
      expect(state.lastLoad).toEqual({
        id: row.loadId,
        amountCents: 300,
        status: "DONE",
        createdAt: new Date("2026-12-11T11:55:00.000Z"),
      })
      expect(state.loads).toEqual([state.lastLoad])
    },
  )

  it.each(closedGates)(
    "leaves the load fields off when %s, with no IBEX call",
    async (_name, shut) => {
      const h = setup()
      shut()
      const listWallets = jest.spyOn(h.ibex, "listWallets")
      const state = await okState(h)
      expect(state.step).toBe("ACTIVE")
      expect(state.loadLimits).toBeUndefined()
      expect(state.lastLoad).toBeUndefined()
      expect(state.loads).toEqual([])
      expect(listWallets).not.toHaveBeenCalled()
    },
  )

  const otherSteps: [string, SetupOptions][] = [
    ["IDENTITY_PENDING", { kycStatus: "PENDING" }],
    ["READY", { hasCard: false }],
    ["CLOSED", { status: "CLOSED" }],
  ]

  it.each(otherSteps)(
    "leaves the load fields off on %s, with no IBEX call",
    async (step, options) => {
      const h = setup(options)
      const listWallets = jest.spyOn(h.ibex, "listWallets")
      const state = await okState(h)
      expect(state.step).toBe(step)
      expect(state.loadLimits).toBeUndefined()
      expect(state.lastLoad).toBeUndefined()
      expect(state.loads).toEqual([])
      expect(listWallets).not.toHaveBeenCalled()
    },
  )

  it("answers OFF with no load fields when the feature is off", async () => {
    const h = setup()
    mockConfig.enabled = false
    const state = await getVirtualCardState(h.account)
    if (state instanceof Error) throw state
    expect(state).toEqual({ step: "OFF", purchases: [], testTools: false })
  })

  it("counts today from the pinned 05:00 UTC boundary", async () => {
    const h = setup()
    await insertLoad(h, { amountCents: 400, ...moment("2026-12-11T04:59:00.000Z") })
    await insertLoad(h, { amountCents: 150, ...moment("2026-12-11T05:00:00.000Z") })
    await insertLoad(h, { amountCents: 250, ...moment("2026-12-11T11:00:00.000Z") })
    await insertLoad(h, {
      amountCents: 300,
      state: "FAILED",
      ...moment("2026-12-11T06:00:00.000Z"),
    })
    await insertLoad(h, {
      amountCents: 200,
      state: "REFUNDED",
      ...moment("2026-12-11T07:00:00.000Z"),
    })

    h.clock.set(new Date("2026-12-11T12:00:00.000Z"))
    expect((await okState(h)).loadLimits?.leftTodayCents).toBe(600)

    h.clock.set(new Date("2026-12-12T04:59:00.000Z"))
    expect((await okState(h)).loadLimits?.leftTodayCents).toBe(600)

    h.clock.set(new Date("2026-12-12T05:00:00.000Z"))
    expect((await okState(h)).loadLimits?.leftTodayCents).toBe(1000)
  })

  it("leaves cashCents off when the Cash read fails", async () => {
    const h = setup()
    h.ibex.getBalance = async () => new Error("balance read failed")
    const state = await okState(h)
    expect(state.loadLimits).toEqual({
      enabled: true,
      minCents: 100,
      maxCents: 500,
      leftTodayCents: 1000,
    })
    expect(state.loadLimits).not.toHaveProperty("cashCents")
  })

  it("a Cash read that throws drops only cashCents and logs the error name", async () => {
    const h = setup()
    await insertLoad(h, { amountCents: 300, ...moment("2026-12-11T11:55:00.000Z") })
    const warn = jest.spyOn(virtualCardLogger, "warn")
    h.ibex.getBalance = async () => {
      throw new TypeError("wallet w-user-usdt provider said no")
    }
    const state = await okState(h)
    expect(state.loadLimits).toEqual({
      enabled: true,
      minCents: 100,
      maxCents: 500,
      leftTodayCents: 700,
    })
    expect(state.loads).toHaveLength(1)
    expect(state.lastLoad?.amountCents).toBe(300)
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ errName: "TypeError" }),
      expect.any(String),
    )
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/w-user-usdt|provider said no/)
    warn.mockRestore()
  })

  it("a load read that throws leaves the load fields out and still answers", async () => {
    const h = setup()
    const warn = jest.spyOn(virtualCardLogger, "warn")
    h.store.list = async () => {
      throw new RangeError("loads for w-user-usdt unreadable")
    }
    const state = await okState(h)
    expect(state.step).toBe("ACTIVE")
    expect(state.card).toBeDefined()
    expect(state).not.toHaveProperty("loadLimits")
    expect(state).not.toHaveProperty("lastLoad")
    expect(state.loads).toEqual([])
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ errName: "RangeError" }),
      "card load fields not readable",
    )
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/w-user-usdt|unreadable/)
    warn.mockRestore()
  })

  it("prefers an open load older than the ten minute window", async () => {
    const h = setup()
    const open = await insertLoad(h, {
      state: "DEBITED",
      open: true,
      amountCents: 200,
      ...moment("2026-12-11T11:20:00.000Z"),
    })
    const newer = await insertLoad(h, {
      amountCents: 100,
      ...moment("2026-12-11T11:58:00.000Z"),
    })
    const state = await okState(h)
    expect(state.lastLoad).toEqual({
      id: open.loadId,
      amountCents: 200,
      status: "PENDING",
      createdAt: new Date("2026-12-11T11:20:00.000Z"),
    })
    expect(state.loads?.map((load) => load.id)).toEqual([newer.loadId, open.loadId])
  })

  it("shows at most 20 loads, newest first, without the failed ones", async () => {
    const h = setup()
    for (let i = 0; i < 25; i += 1) {
      const date = new Date(Date.UTC(2026, 11, 11, 6, i))
      await insertLoad(h, { amountCents: 10 + i, createdAt: date, updatedAt: date })
    }
    const failedAt = new Date(Date.UTC(2026, 11, 11, 6, 30))
    await insertLoad(h, {
      amountCents: 500,
      state: "FAILED",
      createdAt: failedAt,
      updatedAt: failedAt,
    })

    const state = await okState(h)
    expect(state.loads).toHaveLength(20)
    expect(state.loads?.map((load) => load.amountCents)).toEqual(
      Array.from({ length: 20 }, (_unused, index) => 34 - index),
    )
    expect(state.loads?.some((load) => load.status === "FAILED")).toBe(false)
    const times = state.loads?.map((load) => load.createdAt.getTime()) ?? []
    expect(times).toEqual([...times].sort((a, b) => b - a))
  })
})
