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
  createMemoryLock,
  LoadHarness,
  pausePoint,
  REVIEW_AFTER_MS,
  testGridConfig,
} from "./memory-load-store"

const mockConfig = testGridConfig()

const lateOf = (step: string, outcome: string, fromState: string) => ({
  step,
  outcome,
  fromState,
  at: new Date("2026-12-11T12:05:00.000Z"),
})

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

const resolve = (
  h: LoadHarness,
  loadId: string,
  outcome: CardLoadOutcome,
  paymentHash?: string,
) => resolveCardLoad({ loadId, outcome, paymentHash, deps: h.deps })

// Sets every refund invoice's expiry, relative to the harness clock.
const expireRefunds = (h: LoadHarness, loadId: string, msFromNow: number) => {
  const load = h.store.get(loadId) as CardLoad
  h.store.tamper(loadId, {
    "refund.invoices": (load.refund?.invoices ?? []).map((invoice) => ({
      ...invoice,
      expiresAt: new Date(h.clock.now.getTime() + msFromNow),
    })),
  })
}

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
    ["DEBITED", ["debited", "not-debited", "credited", "refunded", "not-refunded"]],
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

  it("REFUNDING refunded needs a recorded invoice hash, then is REFUNDED and moves nothing", async () => {
    const h = createLoadHarness()
    const load = await reviewed(h, "REFUNDING")
    const before = counts(h)
    expect(await resolve(h, load.loadId, "refunded")).toBeInstanceOf(
      GridInvalidInputError,
    )
    expect(await resolve(h, load.loadId, "refunded", "f".repeat(64))).toBeInstanceOf(
      GridInvalidInputError,
    )
    const hash = load.refund?.invoices?.[0].paymentHash as string
    const done = await resolve(h, load.loadId, "refunded", hash)
    expect(done).toMatchObject({ state: "REFUNDED" })
    expect((done as CardLoad).refund?.invoices?.[0].payOutcome).toBe("succeeded")
    expect(counts(h)).toEqual(before)
    expect(h.events[h.events.length - 1]).toMatchObject({ phase: "refunded" })
  })

  it("REFUNDING not-refunded, every invoice expired, makes one fresh refund", async () => {
    const h = createLoadHarness()
    const load = await reviewed(h, "REFUNDING")
    expireRefunds(h, load.loadId, -1000)
    const done = await resolve(h, load.loadId, "not-refunded")
    expect(done).toMatchObject({ state: "REFUNDED" })
    expect(counts(h)).toEqual({ mints: 3, pays: 3, credits: 1 })
    expect(h.ibex.cents("w-user-usdt")).toBe(2000)
  })

  it("DEBITED not-credited refunds once: no credit was sent", async () => {
    const h = createLoadHarness()
    const load = await reviewed(h, "DEBITED")
    const done = await resolve(h, load.loadId, "not-credited")
    expect(done).toMatchObject({ state: "REFUNDED" })
    expect(counts(h)).toEqual({ mints: 2, pays: 2, credits: 0 })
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

describe("resolveCardLoad: the record outranks the person", () => {
  type Guard = [
    string,
    From,
    CardLoadOutcome,
    Record<string, unknown> | undefined,
    string,
  ]
  const guards: Guard[] = [
    [
      "not-debited after a recorded successful debit",
      "PENDING_DEBIT",
      "not-debited",
      { "debit.payOutcome": "succeeded" },
      "debit.payOutcome",
    ],
    [
      "not-debited with a debit transaction id",
      "PENDING_DEBIT",
      "not-debited",
      { "debit.transactionId": "ibex-tx-9" },
      "debit.transactionId",
    ],
    [
      "debited after a credit attempt",
      "PENDING_DEBIT",
      "debited",
      { "credit.attempts": 1 },
      "credit.attempts",
    ],
    [
      "not-credited with a credit reference",
      "CREDITING",
      "not-credited",
      { "credit.reference": "ref-1" },
      "credit.reference",
    ],
    [
      "not-credited from DEBITED after a credit attempt",
      "DEBITED",
      "not-credited",
      { "credit.attempts": 1 },
      "credit.attempts",
    ],
    [
      "not-refunded with a refund invoice paid",
      "REFUNDING",
      "not-refunded",
      { "refund.transactionId": "ibex-tx-8" },
      "refund.transactionId",
    ],
    [
      "not-refunded with an invoice not yet expired",
      "REFUNDING",
      "not-refunded",
      undefined,
      "refund.invoices.expiresAt",
    ],
    [
      "debited after a late debit failure",
      "PENDING_DEBIT",
      "debited",
      { lateOutcomes: [lateOf("debit", "failed", "PENDING_DEBIT")] },
      "debit.payOutcome",
    ],
    [
      "not-credited after a late credit",
      "CREDITING",
      "not-credited",
      { lateOutcomes: [lateOf("credit", "credited", "CREDITING")] },
      "lateOutcomes.credit",
    ],
    [
      "credited after a late rejected credit",
      "CREDITING",
      "credited",
      { lateOutcomes: [lateOf("credit", "rejected", "CREDITING")] },
      "credit.rejected",
    ],
    [
      "not-refunded after a late refund success",
      "REFUNDING",
      "not-refunded",
      { lateOutcomes: [lateOf("refund", "succeeded", "REFUNDING")] },
      "lateOutcomes.refund",
    ],
  ]

  it.each(guards)(
    "refuses %s and moves nothing",
    async (_name, from, outcome, facts, field) => {
      const h = createLoadHarness()
      const load = await reviewed(h, from)
      if (from === "REFUNDING") expireRefunds(h, load.loadId, facts ? -1000 : 60 * 1000)
      if (facts) h.store.tamper(load.loadId, facts)
      const before = counts(h)
      const refused = await resolve(h, load.loadId, outcome)
      expect(refused).toBeInstanceOf(GridInvalidInputError)
      expect((refused as Error).message).toContain(field)
      expect(h.store.get(load.loadId)?.state).toBe("NEEDS_REVIEW")
      expect(counts(h)).toEqual(before)
    },
  )

  it("refuses not-debited after a lost write kept a successful debit", async () => {
    const h = createLoadHarness()
    h.store.failTransition((t) => t.set.state === "DEBITED")
    const result = await loadVirtualCard({
      account: h.account,
      amountCents: 300,
      clientKey: KEY,
      deps: h.deps,
    })
    if (result instanceof Error) throw result
    expect(result.load).toMatchObject({
      state: "NEEDS_REVIEW",
      reviewFrom: "PENDING_DEBIT",
    })
    expect(await resolve(h, result.load.loadId, "not-debited")).toBeInstanceOf(
      GridInvalidInputError,
    )
    expect(h.store.get(result.load.loadId)?.state).toBe("NEEDS_REVIEW")
  })

  it("refuses not-debited when a slow debit pay succeeded after the load went to review", async () => {
    // The request's lock lapsed: the reconciler and the request both run.
    const h = createLoadHarness()
    h.deps.lock = createMemoryLock({ exclusive: false }).lock
    const pause = pausePoint()
    h.deps.cash = {
      ...h.ibex,
      payInvoice: async (args) => {
        pause.arrive()
        await pause.released
        return h.ibex.payInvoice(args)
      },
    }
    const request = loadVirtualCard({
      account: h.account,
      amountCents: 300,
      clientKey: KEY,
      deps: h.deps,
    })
    await pause.arrived
    h.clock.advance(REVIEW_AFTER_MS + 60 * 1000)
    await reconcileCardLoads({ now: h.clock.now, deps: { ...h.deps, cash: h.ibex } })
    const parked = h.store.rows()[0]
    expect(parked).toMatchObject({ state: "NEEDS_REVIEW", reviewReason: "debit-unknown" })
    pause.release()
    await request
    const load = h.store.get(parked.loadId) as CardLoad
    expect(load.state).toBe("NEEDS_REVIEW")
    expect(load.debit?.payOutcome).toBeUndefined()
    expect(load.lateOutcomes).toEqual([
      expect.objectContaining({ step: "debit", outcome: "succeeded" }),
    ])
    const refused = await resolve(h, load.loadId, "not-debited")
    expect(refused).toBeInstanceOf(GridInvalidInputError)
    expect((refused as Error).message).toContain("lateOutcomes.debit")
    expect(h.store.get(load.loadId)?.state).toBe("NEEDS_REVIEW")
  })

  it("refuses debited after a lost write kept a definite debit failure", async () => {
    const h = createLoadHarness()
    h.ibex.nextPay("failed")
    h.store.failTransition((t) => t.set.state === "FAILED")
    const result = await loadVirtualCard({
      account: h.account,
      amountCents: 300,
      clientKey: KEY,
      deps: h.deps,
    })
    if (result instanceof Error) throw result
    expect(result.load).toMatchObject({
      state: "NEEDS_REVIEW",
      reviewFrom: "PENDING_DEBIT",
    })
    const refused = await resolve(h, result.load.loadId, "debited")
    expect((refused as Error).message).toContain("debit.payOutcome")
    expect(h.rail.funds).toHaveLength(0)
  })

  it("refuses credited after a lost write kept a rejected credit", async () => {
    const h = createLoadHarness()
    h.rail.next("rejected")
    h.store.failTransition((t) => t.set.state === "REFUNDING")
    const result = await loadVirtualCard({
      account: h.account,
      amountCents: 300,
      clientKey: KEY,
      deps: h.deps,
    })
    if (result instanceof Error) throw result
    expect(result.load).toMatchObject({
      state: "NEEDS_REVIEW",
      reviewFrom: "CREDITING",
      failureCode: "CREDIT_REJECTED",
    })
    const refused = await resolve(h, result.load.loadId, "credited")
    expect((refused as Error).message).toContain("credit.rejected")
    expect(h.store.get(result.load.loadId)?.state).toBe("NEEDS_REVIEW")
  })

  it("refuses not-refunded when a refund invoice is recorded paid", async () => {
    const h = createLoadHarness()
    const load = await reviewed(h, "REFUNDING")
    expireRefunds(h, load.loadId, -1000)
    const invoices = (h.store.get(load.loadId) as CardLoad).refund?.invoices ?? []
    h.store.tamper(load.loadId, {
      "refund.invoices": invoices.map((i) => ({ ...i, payOutcome: "succeeded" })),
    })
    expect(await resolve(h, load.loadId, "not-refunded")).toBeInstanceOf(
      GridInvalidInputError,
    )
    expect(h.ibex.counts.pays).toBe(2)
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
