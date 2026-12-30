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

import { loadStatusOf, startOfLoadDay } from "@app/virtual-card/load/gate"
import { loadVirtualCard } from "@app/virtual-card/load/load"
import { reconcileCardLoads } from "@app/virtual-card/load/reconcile"
import {
  CardFrozenError,
  CardLoadBusyError,
  CardLoadCurrencyMismatchError,
  CardLoadNotAllowedError,
  CardLoadNotEnoughCashError,
  CardLoadOffError,
  CardLoadOverLimitError,
  CardLoadTooSmallError,
  GridInvalidInputError,
  GridNotReadyError,
  GridUnavailableError,
} from "@services/grid/errors"

import {
  createLoadHarness,
  DOLLAR_ACCOUNT,
  LoadHarness,
  pausePoint,
  testGridConfig,
} from "./memory-load-store"

const mockConfig = testGridConfig()

const KEY = "key-0001-abcd"

beforeEach(() => {
  Object.assign(mockConfig, testGridConfig())
})

const run = (h: LoadHarness, amountCents = 300, clientKey = KEY) =>
  loadVirtualCard({ account: h.account, amountCents, clientKey, deps: h.deps })

const ok = async (h: LoadHarness, amountCents = 300, clientKey = KEY) => {
  const result = await run(h, amountCents, clientKey)
  if (result instanceof Error) throw result
  return result.load
}

const reconcileAfter = async (h: LoadHarness, minutes: number) => {
  h.clock.advance(minutes * 60 * 1000)
  const result = await reconcileCardLoads({ now: h.clock.now, deps: h.deps })
  if (result instanceof Error) throw result
}

const moneyCounts = (h: LoadHarness) => ({
  mints: h.ibex.counts.mints,
  pays: h.ibex.counts.pays,
  credits: h.rail.funds.length,
})

describe("loadVirtualCard refusals", () => {
  type Case = [string, (h: LoadHarness) => void, unknown, number?, string?]
  const cases: Case[] = [
    ["loading off", () => (mockConfig.load.enabled = false), CardLoadOffError],
    [
      "an account off the allowlist",
      () => (mockConfig.load.allowedAccountIds = []),
      CardLoadNotAllowedError,
    ],
    ["no rail", (h) => (h.deps.rail = () => undefined), CardLoadOffError],
    ["a short client key", () => undefined, GridInvalidInputError, 300, "short"],
    ["a key with a space", () => undefined, GridInvalidInputError, 300, "key with space"],
    ["a fractional amount", () => undefined, GridInvalidInputError, 150.5],
    ["below the minimum", () => undefined, CardLoadTooSmallError, 99],
    ["above the maximum", () => undefined, CardLoadOverLimitError, 501],
    [
      "a locked account",
      (h) => ((h.account as { status: string }).status = "locked"),
      CardLoadNotAllowedError,
    ],
    [
      "a level below the card's",
      (h) => ((h.account as { level: number }).level = 0),
      CardLoadNotAllowedError,
    ],
    [
      "an account with no level",
      (h) => ((h.account as { level?: number }).level = undefined),
      CardLoadNotAllowedError,
    ],
    [
      "a cash-out hold",
      (h) =>
        ((h.account as { cashoutHold?: unknown }).cashoutHold = {
          reason: "r",
          source: "s",
        }),
      CardLoadNotAllowedError,
    ],
    ["no card", (h) => (h.card.issued = false), GridNotReadyError],
    ["a frozen card", (h) => (h.card.status = "FROZEN"), CardFrozenError],
    ["a card not active", (h) => (h.card.status = "PROCESSING"), GridNotReadyError],
    [
      "a card that cannot be read",
      (h) => (h.deps.getCardStatus = async () => new Error("down")),
      GridUnavailableError,
    ],
    [
      "wallets of two currencies",
      (h) =>
        (h.deps.cash = {
          ...h.ibex,
          findWallet: async (id) => ({
            id,
            accountId: "acct-flash" as AccountId,
            currency: "USD",
          }),
        }),
      CardLoadCurrencyMismatchError,
    ],
    [
      "a wallet migration in progress",
      (h) => h.ibex.setRoute(new Error("migrating")),
      GridUnavailableError,
    ],
    [
      "not enough cash",
      (h) => h.ibex.setMicros("w-user-usdt", 299 * 10000),
      CardLoadNotEnoughCashError,
    ],
  ]

  it.each(cases)(
    "refuses %s with zero mints, pays and credits",
    async (_name, arrange, error, amount = 300, key = KEY) => {
      const h = createLoadHarness()
      arrange(h)
      const result = await run(h, amount, key)
      expect(result).toBeInstanceOf(error as new () => Error)
      expect(moneyCounts(h)).toEqual({ mints: 0, pays: 0, credits: 0 })
      expect(h.store.rows()).toHaveLength(0)
    },
  )

  it.each([
    ["the card feature is off", () => (mockConfig.enabled = false)],
    ["loading is off", () => (mockConfig.load.enabled = false)],
  ])("refuses when %s before the store is touched", async (_name, arrange) => {
    const h = createLoadHarness()
    await ok(h, 300, "key-off-0001")
    arrange()
    const store = h.deps.store as unknown as Record<string, unknown>
    const spies = Object.keys(store)
      .filter((name) => typeof store[name] === "function")
      .map((name) => jest.spyOn(store as Record<string, () => unknown>, name))
    const before = moneyCounts(h)

    // A repeated key would be found by the replay lookup; with the feature off it is not read.
    const result = await run(h, 300, "key-off-0001")

    expect(result).toBeInstanceOf(CardLoadOffError)
    expect(spies.length).toBeGreaterThan(0)
    for (const spy of spies) expect(spy).not.toHaveBeenCalled()
    expect(moneyCounts(h)).toEqual(before)
  })

  it("with loading on, a repeated key off the allowlist still gets its own load", async () => {
    const h = createLoadHarness()
    const first = await ok(h, 300, "key-replay-0001")
    mockConfig.load.allowedAccountIds = []
    const again = await ok(h, 300, "key-replay-0001")
    expect(again.loadId).toBe(first.loadId)
  })

  it("refuses over today's limit and says what is left", async () => {
    const h = createLoadHarness()
    await ok(h, 500, "key-day-0001")
    await ok(h, 400, "key-day-0002")
    const before = moneyCounts(h)
    const result = await run(h, 200, "key-day-0003")
    expect(result).toBeInstanceOf(CardLoadOverLimitError)
    expect((result as CardLoadOverLimitError).leftTodayCents).toBe(100)
    expect(moneyCounts(h)).toEqual(before)
  })
})

describe("loadVirtualCard", () => {
  it("moves the cash to the Flash wallet and credits the card", async () => {
    const h = createLoadHarness()
    const load = await ok(h)
    expect(load.state).toBe("CREDITED")
    expect(load.open).toBe(false)
    expect(h.ibex.cents("w-user-usdt")).toBe(1700)
    expect(h.ibex.cents("w-flash-usdt")).toBe(100300)
    expect(h.rail.credited(DOLLAR_ACCOUNT)).toBe(300)
    expect(h.rail.funds).toEqual([
      { key: `flash-load-${load.loadId}`, accountId: DOLLAR_ACCOUNT, amountCents: 300 },
    ])
    expect(load.debit?.transactionId).toMatch(/^ibex-tx-/)
    expect(load.debit?.payAttemptedAt).toBeDefined()
    expect(load.route).toBe("usdt")
    expect(load.currency).toBe("USDT")
    expect(moneyCounts(h)).toEqual({ mints: 1, pays: 1, credits: 1 })
    expect(h.events).toHaveLength(0)
    expect(loadStatusOf(load.state)).toBe("DONE")
  })

  it("a double tap with one key returns the same load and moves money once", async () => {
    const h = createLoadHarness()
    const first = await ok(h)
    const second = await ok(h)
    expect(second.loadId).toBe(first.loadId)
    expect(moneyCounts(h)).toEqual({ mints: 1, pays: 1, credits: 1 })
  })

  it("a definite debit failure is FAILED and credits nothing", async () => {
    const h = createLoadHarness()
    h.ibex.nextPay("failed")
    const load = await ok(h)
    expect(load.state).toBe("FAILED")
    expect(load.debit?.payOutcome).toBe("failed")
    expect(h.rail.funds).toHaveLength(0)
    expect(h.ibex.cents("w-user-usdt")).toBe(2000)
  })

  it("a debit invoice mint error is FAILED with nothing to pay", async () => {
    const h = createLoadHarness()
    h.ibex.nextMint("throw")
    const load = await ok(h)
    expect(load.state).toBe("FAILED")
    expect(h.ibex.counts.pays).toBe(0)
  })

  it("a pending debit settled by hash goes on to the credit", async () => {
    const h = createLoadHarness()
    h.ibex.nextPay("pending")
    const load = await ok(h)
    expect(load.state).toBe("CREDITED")
    expect(moneyCounts(h)).toEqual({ mints: 1, pays: 1, credits: 1 })
  })

  it("a debit pay with no answer and an open invoice stays PENDING_DEBIT, never FAILED", async () => {
    const h = createLoadHarness()
    h.ibex.nextPay("throwBeforePaying")
    const load = await ok(h)
    expect(load.state).toBe("PENDING_DEBIT")
    expect(load.debit?.payOutcome).toBe("unknown")
    expect(h.rail.funds).toHaveLength(0)
    expect(loadStatusOf(load.state)).toBe("PENDING")
  })

  it("a rejected credit refunds the cash", async () => {
    const h = createLoadHarness()
    h.rail.next("rejected")
    const load = await ok(h)
    expect(load.state).toBe("REFUNDED")
    expect(load.credit?.code).toBe("INVALID_INPUT")
    expect(load.refund?.invoices).toHaveLength(1)
    expect(load.refund?.invoices?.[0].payOutcome).toBe("succeeded")
    expect(h.ibex.cents("w-user-usdt")).toBe(2000)
    expect(h.ibex.counts).toEqual({ mints: 2, pays: 2 })
    expect(h.events.map((e) => e.phase)).toEqual(["refunded"])
    expect(h.events[0]).toMatchObject({ flow: "card-load", status: "success" })
  })

  it("the sandbox fail amount refunds without calling the provider", async () => {
    const h = createLoadHarness({ failAmountCents: 400 })
    const load = await ok(h, 400)
    expect(load.state).toBe("REFUNDED")
    expect(load.credit?.code).toBe("SANDBOX_SIMULATED")
    expect(h.rail.funds).toHaveLength(0)
    expect(h.ibex.cents("w-user-usdt")).toBe(2000)
  })

  it.each([
    ["unauthorized", "HTTP_401"],
    ["forbidden", "HTTP_403"],
  ] as const)("a rail %s raises an ops event and refunds", async (answer, code) => {
    const h = createLoadHarness()
    h.rail.next(answer)
    const load = await ok(h)
    expect(load.state).toBe("REFUNDED")
    expect(h.events.map((e) => [e.phase, e.error])).toEqual([
      ["rail-refused", code],
      ["refunded", "CREDIT_REJECTED"],
    ])
  })

  it.each(["timeout", "server"] as const)(
    "an unknown credit (%s) stays CREDITING and never refunds",
    async (answer) => {
      const h = createLoadHarness()
      h.rail.next(answer)
      const load = await ok(h)
      expect(load.state).toBe("CREDITING")
      expect(h.ibex.counts).toEqual({ mints: 1, pays: 1 })
      expect(loadStatusOf(load.state)).toBe("PENDING")
    },
  )

  it("stops after three failed refund rounds and asks a person", async () => {
    const h = createLoadHarness()
    h.rail.next("rejected")
    h.ibex.nextPay("pending") // the debit settles by hash
    h.ibex.nextPay("failed")
    h.ibex.nextPay("failed")
    h.ibex.nextPay("failed")
    // One round per pass: the request makes the first, the reconciler the next two.
    expect((await ok(h)).state).toBe("REFUNDING")
    expect(h.ibex.counts).toEqual({ mints: 2, pays: 2 })
    await reconcileAfter(h, 3)
    expect(h.store.rows()[0].state).toBe("REFUNDING")
    await reconcileAfter(h, 3)
    expect(h.store.rows()[0].state).toBe("REFUNDING")
    await reconcileAfter(h, 3)
    const load = h.store.rows()[0]
    expect(load.state).toBe("NEEDS_REVIEW")
    expect(load.reviewFrom).toBe("REFUNDING")
    expect(load.reviewReason).toBe("refund-rounds")
    expect(load.refund?.invoices?.map((i) => i.payOutcome)).toEqual([
      "failed",
      "failed",
      "failed",
    ])
    expect(h.ibex.counts).toEqual({ mints: 4, pays: 4 })
    expect(h.events.map((e) => e.phase)).toEqual([
      "refund-round-failed",
      "refund-round-failed",
      "refund-round-failed",
      "needs-review",
    ])
    expect(loadStatusOf(load.state)).toBe("CHECKING")
  })

  it("a refund round that fails once is followed by a fresh invoice", async () => {
    const h = createLoadHarness()
    h.rail.next("rejected")
    h.ibex.nextPay("pending")
    h.ibex.nextPay("failed")
    expect((await ok(h)).state).toBe("REFUNDING")
    await reconcileAfter(h, 3)
    const load = h.store.rows()[0]
    expect(load.state).toBe("REFUNDED")
    expect(load.refund?.invoices?.map((i) => i.payOutcome)).toEqual([
      "failed",
      "succeeded",
    ])
    expect(h.ibex.cents("w-user-usdt")).toBe(2000)
  })

  it("a lock error is BUSY with zero mints", async () => {
    const h = createLoadHarness()
    h.lock.failNext()
    expect(await run(h)).toBeInstanceOf(CardLoadBusyError)
    expect(moneyCounts(h)).toEqual({ mints: 0, pays: 0, credits: 0 })
  })

  it("a second key while a load is open is BUSY", async () => {
    const h = createLoadHarness()
    h.rail.next("timeout")
    expect((await ok(h, 300, "key-open-0001")).state).toBe("CREDITING")
    const before = moneyCounts(h)
    expect(await run(h, 300, "key-open-0002")).toBeInstanceOf(CardLoadBusyError)
    expect(moneyCounts(h)).toEqual(before)
  })
})

describe("compare-and-set around money calls", () => {
  it("a conflict on the debit payAttemptedAt write makes zero pays", async () => {
    const h = createLoadHarness()
    h.store.failTransition((t) => "debit.payAttemptedAt" in t.set)
    const load = await ok(h)
    expect(load.state).toBe("PENDING_DEBIT")
    expect(load.debit?.payAttemptedAt).toBeUndefined()
    expect(h.ibex.counts.pays).toBe(0)
  })

  it("an error on the debit payAttemptedAt write makes zero pays", async () => {
    const h = createLoadHarness()
    h.store.failTransition((t) => "debit.payAttemptedAt" in t.set, "error")
    await ok(h)
    expect(h.ibex.counts.pays).toBe(0)
  })

  it("a conflict on the credit attempt write makes zero credits", async () => {
    const h = createLoadHarness()
    h.store.failTransition((t) => t.set.state === "CREDITING")
    const load = await ok(h)
    expect(load.state).toBe("DEBITED")
    expect(h.rail.funds).toHaveLength(0)
  })

  it("a conflict on a refund invoice's payAttemptedAt write makes zero refund pays", async () => {
    const h = createLoadHarness()
    h.rail.next("rejected")
    h.store.failTransition((t) => {
      const invoices = t.set["refund.invoices"] as { payAttemptedAt?: Date }[] | undefined
      return invoices?.some((i) => i.payAttemptedAt !== undefined) ?? false
    })
    const load = await ok(h)
    expect(load.state).toBe("REFUNDING")
    expect(h.ibex.counts.pays).toBe(1)
  })

  it("a lost write after the debit pay forces review and keeps the outcome", async () => {
    const h = createLoadHarness()
    h.store.failTransition((t) => t.set.state === "DEBITED")
    const load = await ok(h)
    expect(load.state).toBe("NEEDS_REVIEW")
    expect(load.reviewFrom).toBe("PENDING_DEBIT")
    expect(load.reviewReason).toBe("lost-write")
    expect(load.debit?.payOutcome).toBe("succeeded")
    expect(load.debit?.transactionId).toMatch(/^ibex-tx-/)
    expect(h.rail.funds).toHaveLength(0)
    expect(h.events).toEqual([
      expect.objectContaining({
        phase: "needs-review",
        step: "debit",
        meta: expect.objectContaining({ outcome: "succeeded", forced: "written" }),
      }),
    ])
  })

  it("a lost write after the credit forces review, and no refund follows", async () => {
    const h = createLoadHarness()
    h.store.failTransition((t) => t.set.state === "CREDITED")
    const load = await ok(h)
    expect(load.state).toBe("NEEDS_REVIEW")
    expect(load.reviewFrom).toBe("CREDITING")
    expect(h.ibex.counts.pays).toBe(1)
  })

  it("when the forced review fails too, the ops event is still raised", async () => {
    const h = createLoadHarness()
    h.store.failTransition((t) => t.set.state === "DEBITED", "error")
    h.store.failNextForceReview()
    await ok(h)
    expect(h.events).toEqual([
      expect.objectContaining({
        phase: "needs-review",
        step: "debit",
        meta: expect.objectContaining({ outcome: "succeeded", forced: "failed" }),
      }),
    ])
    expect(h.rail.funds).toHaveLength(0)
  })
})

describe("the account lock", () => {
  it("after the lock is lost, no further pay or credit is made", async () => {
    const h = createLoadHarness()
    const payInvoice = h.ibex.payInvoice
    h.deps.cash = {
      ...h.ibex,
      payInvoice: async (args) => {
        const answer = await payInvoice(args)
        h.lock.abortAll()
        return answer
      },
    }
    const load = await ok(h)
    expect(load.state).toBe("DEBITED")
    expect(moneyCounts(h)).toEqual({ mints: 1, pays: 1, credits: 0 })
  })

  it("a lock lost before the debit means no debit pay", async () => {
    const h = createLoadHarness()
    const addInvoice = h.ibex.addInvoice
    h.deps.cash = {
      ...h.ibex,
      addInvoice: async (args) => {
        h.lock.abortAll()
        return addInvoice(args)
      },
    }
    const load = await ok(h)
    expect(load.state).toBe("PENDING_DEBIT")
    expect(load.debit?.payAttemptedAt).toBeUndefined()
    expect(h.ibex.counts.pays).toBe(0)
  })

  it("a lock error after the work ran returns the load, not BUSY", async () => {
    const h = createLoadHarness()
    h.lock.errorAfterNext()
    const result = await run(h)
    if (result instanceof Error) throw result
    expect(result.load.state).toBe("CREDITED")
  })

  it("an error text that only says too many requests never makes a pay failed", async () => {
    const h = createLoadHarness()
    const payInvoice = h.ibex.payInvoice
    h.deps.cash = {
      ...h.ibex,
      payInvoice: async (args) => {
        await payInvoice(args)
        return new Error("Too Many Requests")
      },
    }
    const load = await ok(h)
    // Unknown, then settled by hash: credited, and the Cash was taken once.
    expect(load.state).toBe("CREDITED")
    expect(h.ibex.cents("w-user-usdt")).toBe(1700)
    expect(h.rail.funds).toHaveLength(1)
  })
})

describe("interleavings", () => {
  it("a second request while the first sits between debit and credit is BUSY", async () => {
    const h = createLoadHarness()
    const pause = pausePoint()
    const rail = h.rail.rail
    h.deps.rail = () => ({
      ...rail,
      credit: async (args) => {
        pause.arrive()
        await pause.released
        return rail.credit(args)
      },
    })
    const first = run(h, 300, "key-first-001")
    await pause.arrived
    expect(await run(h, 300, "key-second-01")).toBeInstanceOf(CardLoadBusyError)
    const again = await run(h, 300, "key-first-001")
    if (again instanceof Error) throw again
    expect(again.load.state).toBe("CREDITING")
    pause.release()
    const done = await first
    if (done instanceof Error) throw done
    expect(done.load.state).toBe("CREDITED")
    expect(moneyCounts(h)).toEqual({ mints: 1, pays: 1, credits: 1 })
  })
})

describe("the load day", () => {
  it("starts at 05:00 UTC", () => {
    expect(startOfLoadDay(new Date("2026-12-11T04:59:59.000Z")).toISOString()).toBe(
      "2026-12-10T05:00:00.000Z",
    )
    expect(startOfLoadDay(new Date("2026-12-11T05:00:00.000Z")).toISOString()).toBe(
      "2026-12-11T05:00:00.000Z",
    )
    expect(startOfLoadDay(new Date("2026-12-11T23:00:00.000Z")).toISOString()).toBe(
      "2026-12-11T05:00:00.000Z",
    )
  })

  it("counts loads before 05:00 UTC in the day before", async () => {
    const h = createLoadHarness()
    h.clock.set(new Date("2026-12-11T04:00:00.000Z"))
    await ok(h, 500, "key-early-001")
    await ok(h, 500, "key-early-002")
    h.clock.set(new Date("2026-12-11T04:59:00.000Z"))
    expect(await run(h, 100, "key-early-003")).toBeInstanceOf(CardLoadOverLimitError)
    h.clock.set(new Date("2026-12-11T05:00:00.000Z"))
    expect((await ok(h, 100, "key-late-0001")).state).toBe("CREDITED")
  })

  it("does not count FAILED or REFUNDED loads", async () => {
    const h = createLoadHarness()
    h.rail.next("rejected")
    expect((await ok(h, 500, "key-back-0001")).state).toBe("REFUNDED")
    h.ibex.nextPay("failed")
    expect((await ok(h, 500, "key-back-0002")).state).toBe("FAILED")
    expect((await ok(h, 500, "key-back-0003")).state).toBe("CREDITED")
    expect((await ok(h, 500, "key-back-0004")).state).toBe("CREDITED")
  })
})
