// Factories, not automocks: nothing here may reach IBEX, the card provider, Redis or Mongo.
jest.mock("@services/ibex/client", () => ({ __esModule: true, default: {} }))
jest.mock("@services/grid", () => ({}))
jest.mock("@services/redis", () => ({ redis: {}, redisPubSub: {}, redisCache: {} }))
jest.mock("@services/lock", () => ({ redlock: jest.fn() }))
jest.mock("@config", () => ({
  ...jest.requireActual("@config"),
  get GridConfig() {
    return mockConfig
  },
}))

import { CardLoad } from "@app/virtual-card/load/advance"
import { loadVirtualCard } from "@app/virtual-card/load/load"
import { reconcileCardLoads } from "@app/virtual-card/load/reconcile"
import { CardLoadOutcome, resolveCardLoad } from "@app/virtual-card/load/resolve"
import { CouldNotFindError } from "@domain/errors"
import { CardLoadBusyError, GridInvalidInputError } from "@services/grid/errors"

import {
  createLoadHarness,
  LoadHarness,
  pausePoint,
  REVIEW_AFTER_MS,
  testGridConfig,
} from "./memory-load-store"

const mockConfig = testGridConfig()

const KEY = "key-resolve-0001"

beforeEach(() => {
  Object.assign(mockConfig, testGridConfig())
})

type From = "PENDING_DEBIT" | "CREDITING" | "REFUNDING" | "DEBITED"

// Walks a real load into NEEDS_REVIEW from the given state.
const reviewed = async (h: LoadHarness, from: From): Promise<CardLoad> => {
  if (from === "PENDING_DEBIT") {
    h.ibex.nextPay("throwAfterPaying")
    h.ibex.nextCheck("notFound")
  }
  if (from === "CREDITING") h.rail.next("timeout")
  if (from === "REFUNDING") {
    h.rail.next("rejected")
    h.ibex.nextPay("pending")
    h.ibex.nextPay("failed")
    h.ibex.nextPay("failed")
    h.ibex.nextPay("failed")
  }
  if (from === "DEBITED") h.store.failTransition((t) => t.set.state === "CREDITING")
  const result = await loadVirtualCard({
    account: h.account,
    amountCents: 300,
    clientKey: KEY,
    deps: h.deps,
  })
  if (result instanceof Error) throw result
  let load = result.load
  if (load.state !== "NEEDS_REVIEW") {
    h.clock.advance(3 * REVIEW_AFTER_MS + 60 * 1000)
    await reconcileCardLoads({ now: h.clock.now, deps: h.deps })
    load = h.store.get(load.loadId) as CardLoad
  }
  expect(load).toMatchObject({ state: "NEEDS_REVIEW", reviewFrom: from })
  return load
}

const resolve = (h: LoadHarness, loadId: string, outcome: CardLoadOutcome) =>
  resolveCardLoad({ loadId, outcome, deps: h.deps })

const counts = (h: LoadHarness) => ({
  mints: h.ibex.counts.mints,
  pays: h.ibex.counts.pays,
  credits: h.rail.funds.length,
})

describe("resolveCardLoad: outcomes per reviewFrom", () => {
  it.each([
    ["PENDING_DEBIT", ["credited", "not-credited", "refunded", "not-refunded"]],
    ["CREDITING", ["debited", "not-debited", "refunded", "not-refunded"]],
    ["REFUNDING", ["debited", "not-debited", "credited", "not-credited"]],
    [
      "DEBITED",
      ["debited", "not-debited", "credited", "not-credited", "refunded", "not-refunded"],
    ],
  ] as const)("from %s refuses %j and moves nothing", async (from, refused) => {
    const h = createLoadHarness()
    const load = await reviewed(h, from)
    const before = counts(h)
    for (const outcome of refused) {
      expect(await resolve(h, load.loadId, outcome)).toBeInstanceOf(GridInvalidInputError)
    }
    expect(h.store.get(load.loadId)?.state).toBe("NEEDS_REVIEW")
    expect(counts(h)).toEqual(before)
  })

  it("PENDING_DEBIT debited goes on to credit the card", async () => {
    const h = createLoadHarness()
    const load = await reviewed(h, "PENDING_DEBIT")
    const done = await resolve(h, load.loadId, "debited")
    expect(done).toMatchObject({ state: "CREDITED" })
    expect(counts(h)).toEqual({ mints: 1, pays: 1, credits: 1 })
  })

  it("PENDING_DEBIT not-debited is FAILED and moves nothing", async () => {
    const h = createLoadHarness()
    const load = await reviewed(h, "PENDING_DEBIT")
    const before = counts(h)
    expect(await resolve(h, load.loadId, "not-debited")).toMatchObject({
      state: "FAILED",
    })
    expect(counts(h)).toEqual(before)
  })

  it("CREDITING credited is CREDITED and moves nothing", async () => {
    const h = createLoadHarness()
    const load = await reviewed(h, "CREDITING")
    const before = counts(h)
    expect(await resolve(h, load.loadId, "credited")).toMatchObject({ state: "CREDITED" })
    expect(counts(h)).toEqual(before)
  })

  it("CREDITING not-credited refunds once", async () => {
    const h = createLoadHarness()
    const load = await reviewed(h, "CREDITING")
    const done = await resolve(h, load.loadId, "not-credited")
    expect(done).toMatchObject({ state: "REFUNDED" })
    expect(counts(h)).toEqual({ mints: 2, pays: 2, credits: 1 })
    expect(h.ibex.cents("w-user-usdt")).toBe(2000)
  })

  it("REFUNDING refunded is REFUNDED with an ops event and moves nothing", async () => {
    const h = createLoadHarness()
    const load = await reviewed(h, "REFUNDING")
    const before = counts(h)
    expect(await resolve(h, load.loadId, "refunded")).toMatchObject({ state: "REFUNDED" })
    expect(counts(h)).toEqual(before)
    expect(h.events[h.events.length - 1]).toMatchObject({ phase: "refunded" })
  })

  it("REFUNDING not-refunded allows one fresh invoice past the round limit", async () => {
    const h = createLoadHarness()
    const load = await reviewed(h, "REFUNDING")
    const done = await resolve(h, load.loadId, "not-refunded")
    expect(done).toMatchObject({ state: "REFUNDED" })
    expect(counts(h)).toEqual({ mints: 5, pays: 5, credits: 1 })
    expect(h.ibex.cents("w-user-usdt")).toBe(2000)
  })

  it("refuses a load that is not waiting for review", async () => {
    const h = createLoadHarness()
    const result = await loadVirtualCard({
      account: h.account,
      amountCents: 300,
      clientKey: KEY,
      deps: h.deps,
    })
    if (result instanceof Error) throw result
    expect(await resolve(h, result.load.loadId, "not-credited")).toBeInstanceOf(
      GridInvalidInputError,
    )
    expect(counts(h)).toEqual({ mints: 1, pays: 1, credits: 1 })
  })

  it("refuses an unknown load", async () => {
    const h = createLoadHarness()
    expect(await resolve(h, "load-none", "credited")).toBeInstanceOf(CouldNotFindError)
  })
})

describe("interleavings", () => {
  it("two refund resolves for one load make one refund pay", async () => {
    const h = createLoadHarness()
    const load = await reviewed(h, "CREDITING")
    const pause = pausePoint()
    const payInvoice = h.ibex.payInvoice
    h.deps.cash = {
      ...h.ibex,
      payInvoice: async (args) => {
        pause.arrive()
        await pause.released
        return payInvoice(args)
      },
    }
    const first = resolve(h, load.loadId, "not-credited")
    await pause.arrived
    expect(await resolve(h, load.loadId, "not-credited")).toBeInstanceOf(
      CardLoadBusyError,
    )
    pause.release()
    expect(await first).toMatchObject({ state: "REFUNDED" })
    expect(await resolve(h, load.loadId, "not-credited")).toBeInstanceOf(
      GridInvalidInputError,
    )
    expect(counts(h)).toEqual({ mints: 2, pays: 2, credits: 1 })
  })
})
