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
import { LoadDeps, loadVirtualCard } from "@app/virtual-card/load/load"
import {
  reconcileCardLoads,
  startCardLoadReconcileLoop,
} from "@app/virtual-card/load/reconcile"
import { CardFundingRail } from "@services/grid/funding-rail"

import {
  createLoadHarness,
  createMemoryLock,
  DOLLAR_ACCOUNT,
  LoadHarness,
  pausePoint,
  REVIEW_AFTER_MS,
  testGridConfig,
} from "./memory-load-store"

const mockConfig = testGridConfig()

const KEY = "key-reconcile-01"
const MINUTE = 60 * 1000

beforeEach(() => {
  Object.assign(mockConfig, testGridConfig())
})

const loadOnce = async (h: LoadHarness, amountCents = 300): Promise<CardLoad> => {
  const result = await loadVirtualCard({
    account: h.account,
    amountCents,
    clientKey: KEY,
    deps: h.deps,
  })
  if (result instanceof Error) throw result
  return result.load
}

// The dead process's lock is gone; the reconciler takes its own.
const reconcilerDeps = (h: LoadHarness, over: Partial<LoadDeps> = {}): LoadDeps => ({
  ...h.deps,
  lock: createMemoryLock().lock,
  ...over,
})

const reconcileAt = async (h: LoadHarness, msFromStart: number, deps?: LoadDeps) => {
  h.clock.set(new Date(Date.parse("2026-12-11T12:00:00.000Z") + msFromStart))
  const result = await reconcileCardLoads({
    now: h.clock.now,
    deps: deps ?? reconcilerDeps(h),
  })
  if (result instanceof Error) throw result
  return result
}

const only = (h: LoadHarness): CardLoad => {
  const rows = h.store.rows()
  expect(rows).toHaveLength(1)
  return rows[0]
}

const counts = (h: LoadHarness) => ({
  mints: h.ibex.counts.mints,
  pays: h.ibex.counts.pays,
  credits: h.rail.funds.length,
})

// Starts a load that never returns: the process dies at the pause.
const crashWhere = async (
  h: LoadHarness,
  arrange: (stop: () => Promise<void>) => void,
) => {
  const crash = pausePoint()
  let first = true
  arrange(async () => {
    if (!first) return
    first = false
    crash.arrive()
    await crash.released
  })
  // Never awaited: this request is the process that died.
  const dead = loadVirtualCard({
    account: h.account,
    amountCents: 300,
    clientKey: KEY,
    deps: h.deps,
  })
  await Promise.race([crash.arrived, dead])
}

describe("a crash after each step, then the reconciler", () => {
  it("after the debit mint, before the hash is saved: FAILED, zero pays", async () => {
    const h = createLoadHarness()
    const addInvoice = h.ibex.addInvoice
    await crashWhere(h, (stop) => {
      h.deps.cash = {
        ...h.ibex,
        addInvoice: async (args) => {
          const answer = await addInvoice(args)
          await stop()
          return answer
        },
      }
    })
    await reconcileAt(h, 3 * MINUTE)
    expect(only(h).state).toBe("FAILED")
    expect(only(h).failureCode).toBe("DEBIT_NEVER_PAID")
    expect(counts(h)).toEqual({ mints: 1, pays: 0, credits: 0 })
  })

  it("after the hash is saved, before the pay attempt is written: FAILED, zero pays", async () => {
    const h = createLoadHarness()
    const transition = h.store.transition
    await crashWhere(h, (stop) => {
      h.deps.store = {
        ...h.store,
        transition: async (t) => {
          if ("debit.payAttemptedAt" in t.set) await stop()
          return transition(t)
        },
      }
    })
    h.deps.store = h.store
    await reconcileAt(h, 3 * MINUTE)
    expect(only(h).state).toBe("FAILED")
    expect(counts(h).pays).toBe(0)
  })

  it("after the pay attempt is written, before the pay: waits, then NEEDS_REVIEW, never FAILED", async () => {
    const h = createLoadHarness()
    await crashWhere(h, (stop) => {
      h.deps.cash = {
        ...h.ibex,
        payInvoice: async (args) => {
          await stop()
          return h.ibex.payInvoice(args)
        },
      }
    })
    h.deps.cash = h.ibex
    await reconcileAt(h, 3 * MINUTE)
    expect(only(h).state).toBe("PENDING_DEBIT")
    await reconcileAt(h, 9 * MINUTE)
    expect(only(h).state).toBe("PENDING_DEBIT")
    await reconcileAt(h, REVIEW_AFTER_MS + MINUTE)
    expect(only(h)).toMatchObject({
      state: "NEEDS_REVIEW",
      reviewFrom: "PENDING_DEBIT",
      reviewReason: "debit-unknown",
    })
    expect(counts(h)).toEqual({ mints: 1, pays: 0, credits: 0 })
    expect(h.events.map((e) => e.phase)).toEqual(["needs-review"])
  })

  it("after the debit pay, before its outcome is written: settled by hash, then credited", async () => {
    const h = createLoadHarness()
    await crashWhere(h, (stop) => {
      h.deps.cash = {
        ...h.ibex,
        payInvoice: async (args) => {
          const answer = await h.ibex.payInvoice(args)
          await stop()
          return answer
        },
      }
    })
    h.deps.cash = h.ibex
    await reconcileAt(h, 3 * MINUTE)
    expect(only(h).state).toBe("CREDITED")
    expect(counts(h)).toEqual({ mints: 1, pays: 1, credits: 1 })
    expect(h.rail.credited(DOLLAR_ACCOUNT)).toBe(300)
  })

  it("after DEBITED, before the credit attempt: credited once", async () => {
    const h = createLoadHarness()
    const transition = h.store.transition
    await crashWhere(h, (stop) => {
      h.deps.store = {
        ...h.store,
        transition: async (t) => {
          if (t.set.state === "CREDITING") await stop()
          return transition(t)
        },
      }
    })
    expect(only(h).state).toBe("DEBITED")
    await reconcileAt(h, 3 * MINUTE, reconcilerDeps(h, { store: h.store }))
    expect(only(h).state).toBe("CREDITED")
    expect(counts(h)).toEqual({ mints: 1, pays: 1, credits: 1 })
  })

  it.each([
    ["before", false],
    ["after", true],
  ])(
    "%s the credit call: never refunds, NEEDS_REVIEW after the wait",
    async (_when, callFirst) => {
      const h = createLoadHarness()
      const rail = h.rail.rail
      await crashWhere(h, (stop) => {
        h.deps.rail = () => ({
          ...rail,
          credit: async (args) => {
            if (callFirst) {
              const outcome = await rail.credit(args)
              await stop()
              return outcome
            }
            await stop()
            return rail.credit(args)
          },
        })
      })
      const deps = reconcilerDeps(h, { rail: () => rail })
      await reconcileAt(h, 3 * MINUTE, deps)
      expect(only(h).state).toBe("CREDITING")
      await reconcileAt(h, REVIEW_AFTER_MS + MINUTE, deps)
      expect(only(h)).toMatchObject({
        state: "NEEDS_REVIEW",
        reviewFrom: "CREDITING",
        reviewReason: "credit-unknown",
      })
      expect(counts(h)).toEqual({ mints: 1, pays: 1, credits: callFirst ? 1 : 0 })
    },
  )

  it("after a refund invoice is pushed, before its pay attempt: a fresh invoice, one refund pay", async () => {
    const h = createLoadHarness()
    h.rail.next("rejected")
    const transition = h.store.transition
    await crashWhere(h, (stop) => {
      h.deps.store = {
        ...h.store,
        transition: async (t) => {
          const invoices = t.set["refund.invoices"] as
            | { payAttemptedAt?: Date }[]
            | undefined
          if (invoices?.some((i) => i.payAttemptedAt !== undefined)) await stop()
          return transition(t)
        },
      }
    })
    await reconcileAt(h, 3 * MINUTE, reconcilerDeps(h, { store: h.store }))
    const load = only(h)
    expect(load.state).toBe("REFUNDED")
    expect(load.refund?.invoices?.map((i) => Boolean(i.payAttemptedAt))).toEqual([
      false,
      true,
    ])
    expect(counts(h)).toEqual({ mints: 3, pays: 2, credits: 1 })
    expect(h.ibex.cents("w-user-usdt")).toBe(2000)
  })

  it("after the refund pay, before its outcome: settled by hash is REFUNDED, one refund pay", async () => {
    const h = createLoadHarness()
    h.rail.next("rejected")
    let pays = 0
    await crashWhere(h, (stop) => {
      h.deps.cash = {
        ...h.ibex,
        payInvoice: async (args) => {
          const answer = await h.ibex.payInvoice(args)
          pays += 1
          if (pays === 2) await stop()
          return answer
        },
      }
    })
    await reconcileAt(h, 3 * MINUTE, reconcilerDeps(h, { cash: h.ibex }))
    expect(only(h).state).toBe("REFUNDED")
    expect(counts(h)).toEqual({ mints: 2, pays: 2, credits: 1 })
    expect(h.events.map((e) => e.phase)).toEqual(["refunded"])
  })
})

describe("never guess", () => {
  it("a paid debit invoice IBEX has purged stays PENDING_DEBIT, then NEEDS_REVIEW, never FAILED", async () => {
    const h = createLoadHarness()
    h.ibex.nextPay("throwAfterPaying")
    h.ibex.nextCheck("notFound")
    const load = await loadOnce(h)
    expect(load.state).toBe("PENDING_DEBIT")
    h.ibex.purge(load.debit?.paymentHash as string)
    for (const minutes of [3, 5, 9]) {
      await reconcileAt(h, minutes * MINUTE)
      expect(only(h).state).toBe("PENDING_DEBIT")
    }
    await reconcileAt(h, REVIEW_AFTER_MS + MINUTE)
    expect(only(h)).toMatchObject({ state: "NEEDS_REVIEW", reviewFrom: "PENDING_DEBIT" })
    await reconcileAt(h, 3 * REVIEW_AFTER_MS)
    expect(only(h).state).toBe("NEEDS_REVIEW")
    expect(counts(h)).toEqual({ mints: 1, pays: 1, credits: 0 })
  })

  it("a paid refund invoice IBEX has purged never gets a second invoice", async () => {
    const h = createLoadHarness()
    h.rail.next("rejected")
    // The refund pay goes through, the answer is lost, and IBEX purges the paid invoice.
    let pays = 0
    h.deps.cash = {
      ...h.ibex,
      payInvoice: async (args) => {
        pays += 1
        const answer = await h.ibex.payInvoice(args)
        if (pays === 2) {
          const paid = h.ibex.invoices().find((i) => i.bolt11 === args.invoice)
          h.ibex.purge(paid?.hash as string)
          throw new Error("socket hang up")
        }
        return answer
      },
    }
    const load = await loadOnce(h)
    expect(load.state).toBe("REFUNDING")
    expect(load.refund?.invoices?.[0].payOutcome).toBe("unknown")
    expect(h.ibex.cents("w-user-usdt")).toBe(2000)
    await reconcileAt(h, 3 * MINUTE)
    await reconcileAt(h, 6 * MINUTE)
    expect(only(h).state).toBe("REFUNDING")
    await reconcileAt(h, REVIEW_AFTER_MS + MINUTE)
    expect(only(h)).toMatchObject({
      state: "NEEDS_REVIEW",
      reviewFrom: "REFUNDING",
      reviewReason: "refund-unknown",
    })
    expect(only(h).refund?.invoices).toHaveLength(1)
    expect(counts(h)).toEqual({ mints: 2, pays: 2, credits: 1 })
  })

  it("PENDING_DEBIT with a failed pay already recorded goes to FAILED", async () => {
    const h = createLoadHarness()
    h.ibex.nextPay("throwBeforePaying")
    const load = await loadOnce(h)
    h.store.tamper(load.loadId, { "debit.payOutcome": "failed" })
    await reconcileAt(h, 3 * MINUTE)
    expect(only(h).state).toBe("FAILED")
    expect(counts(h).credits).toBe(0)
  })

  it("an unknown credit on a rail that may repeat is sent again with the same key", async () => {
    const h = createLoadHarness()
    h.rail.next("timeout")
    const load = await loadOnce(h)
    const repeatable: CardFundingRail = { ...h.rail.rail, repeatSafe: true }
    h.rail.next("server")
    await reconcileAt(h, 3 * MINUTE, reconcilerDeps(h, { rail: () => repeatable }))
    expect(only(h).state).toBe("CREDITING")
    await reconcileAt(h, 6 * MINUTE, reconcilerDeps(h, { rail: () => repeatable }))
    expect(only(h).state).toBe("CREDITED")
    expect(h.rail.funds.map((f) => f.key)).toEqual([
      `flash-load-${load.loadId}`,
      `flash-load-${load.loadId}`,
      `flash-load-${load.loadId}`,
    ])
    expect(only(h).credit?.attempts).toBe(3)
  })

  it("DEBITED with no rail refunds: nothing was sent", async () => {
    const h = createLoadHarness()
    const transition = h.store.transition
    await crashWhere(h, (stop) => {
      h.deps.store = {
        ...h.store,
        transition: async (t) => {
          if (t.set.state === "CREDITING") await stop()
          return transition(t)
        },
      }
    })
    await reconcileAt(
      h,
      3 * MINUTE,
      reconcilerDeps(h, { store: h.store, rail: () => undefined }),
    )
    expect(only(h)).toMatchObject({ state: "REFUNDED", failureCode: "NO_RAIL" })
    expect(counts(h)).toEqual({ mints: 2, pays: 2, credits: 0 })
    expect(h.ibex.cents("w-user-usdt")).toBe(2000)
  })

  it("with loading switched off, open loads still reach an end", async () => {
    const h = createLoadHarness()
    h.rail.next("timeout")
    await loadOnce(h)
    mockConfig.load.enabled = false
    mockConfig.load.allowedAccountIds = []
    await reconcileAt(h, 3 * MINUTE)
    expect(only(h).state).toBe("CREDITING")
    await reconcileAt(h, REVIEW_AFTER_MS + MINUTE)
    expect(only(h).state).toBe("NEEDS_REVIEW")
    expect(counts(h)).toEqual({ mints: 1, pays: 1, credits: 1 })
  })

  it("with loading switched off, a DEBITED load is still credited", async () => {
    const h = createLoadHarness()
    const transition = h.store.transition
    await crashWhere(h, (stop) => {
      h.deps.store = {
        ...h.store,
        transition: async (t) => {
          if (t.set.state === "CREDITING") await stop()
          return transition(t)
        },
      }
    })
    mockConfig.load.enabled = false
    await reconcileAt(h, 3 * MINUTE, reconcilerDeps(h, { store: h.store }))
    expect(only(h).state).toBe("CREDITED")
  })

  it("a refund mint that always throws reaches NEEDS_REVIEW after 30 minutes", async () => {
    const h = createLoadHarness()
    h.rail.next("rejected")
    const addInvoice = h.ibex.addInvoice
    h.deps.cash = {
      ...h.ibex,
      addInvoice: async (args) => {
        if (args.memo === "Visa card load returned") throw new Error("mint down")
        return addInvoice(args)
      },
    }
    const load = await loadOnce(h)
    expect(load.state).toBe("REFUNDING")
    for (const minutes of [3, 10, 20, 29]) {
      await reconcileAt(h, minutes * MINUTE, reconcilerDeps(h))
      expect(only(h).state).toBe("REFUNDING")
    }
    await reconcileAt(h, 3 * REVIEW_AFTER_MS + MINUTE, reconcilerDeps(h))
    expect(only(h)).toMatchObject({
      state: "NEEDS_REVIEW",
      reviewFrom: "REFUNDING",
      reviewReason: "stuck",
    })
    expect(h.events.map((e) => e.phase)).toEqual(["needs-review"])
    expect(counts(h)).toEqual({ mints: 1, pays: 1, credits: 1 })
  })

  it("leaves NEEDS_REVIEW and fresh loads alone", async () => {
    const h = createLoadHarness()
    h.rail.next("timeout")
    await loadOnce(h)
    h.clock.advance(10 * 1000)
    expect(
      await reconcileCardLoads({ now: h.clock.now, deps: reconcilerDeps(h) }),
    ).toEqual({
      examined: 0,
      skipped: 0,
      advanced: 0,
    })
  })
})

describe("interleavings", () => {
  it("the reconciler skips a load whose request holds the account lock", async () => {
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
    const request = loadVirtualCard({
      account: h.account,
      amountCents: 300,
      clientKey: KEY,
      deps: h.deps,
    })
    await pause.arrived
    const result = await reconcileAt(h, 3 * MINUTE, h.deps)
    expect(result).toEqual({ examined: 1, skipped: 1, advanced: 0 })
    expect(only(h).state).toBe("CREDITING")
    pause.release()
    const done = await request
    if (done instanceof Error) throw done
    expect(done.load.state).toBe("CREDITED")
    expect(counts(h)).toEqual({ mints: 1, pays: 1, credits: 1 })
  })
})

describe("two live actors, no lock between them", () => {
  // The request's lock lapsed mid-pay: both actors run, and only compare-and-set stands
  // between them.
  const openLock = () => createMemoryLock({ exclusive: false }).lock

  it("a debit outcome that arrives after the reconciler credited the load is kept beside it", async () => {
    const h = createLoadHarness()
    h.deps.lock = openLock()
    const pause = pausePoint()
    h.deps.cash = {
      ...h.ibex,
      payInvoice: async (args) => {
        const answer = await h.ibex.payInvoice(args)
        pause.arrive()
        await pause.released
        return answer
      },
    }
    const request = loadVirtualCard({
      account: h.account,
      amountCents: 300,
      clientKey: KEY,
      deps: h.deps,
    })
    await pause.arrived
    await reconcileAt(h, 3 * MINUTE, { ...h.deps, cash: h.ibex })
    expect(only(h).state).toBe("CREDITED")
    pause.release()
    const done = await request
    if (done instanceof Error) throw done
    expect(done.load.state).toBe("CREDITED")
    expect(only(h)).toMatchObject({ state: "CREDITED", open: false })
    expect(only(h).lateOutcomes).toEqual([
      expect.objectContaining({
        step: "debit",
        outcome: "succeeded",
        fromState: "PENDING_DEBIT",
      }),
    ])
    expect(counts(h)).toEqual({ mints: 1, pays: 1, credits: 1 })
    expect(h.events.map((e) => e.phase)).toEqual(["late-outcome"])
  })

  it("a refund outcome that arrives after the reconciler refunded the load is kept beside it", async () => {
    const h = createLoadHarness()
    h.deps.lock = openLock()
    h.rail.next("rejected")
    const pause = pausePoint()
    let pays = 0
    h.deps.cash = {
      ...h.ibex,
      payInvoice: async (args) => {
        const answer = await h.ibex.payInvoice(args)
        pays += 1
        if (pays === 2) {
          pause.arrive()
          await pause.released
        }
        return answer
      },
    }
    const request = loadVirtualCard({
      account: h.account,
      amountCents: 300,
      clientKey: KEY,
      deps: h.deps,
    })
    await pause.arrived
    await reconcileAt(h, 3 * MINUTE, { ...h.deps, cash: h.ibex })
    expect(only(h).state).toBe("REFUNDED")
    pause.release()
    await request
    expect(only(h)).toMatchObject({ state: "REFUNDED", open: false })
    expect(only(h).lateOutcomes).toHaveLength(1)
    expect(counts(h)).toEqual({ mints: 2, pays: 2, credits: 1 })
    expect(h.ibex.cents("w-user-usdt")).toBe(2000)
    expect(h.events.map((e) => e.phase)).toEqual(["refunded", "late-outcome"])
  })
})

describe("the loop", () => {
  it("does not start when the card is off", () => {
    mockConfig.enabled = false
    expect(startCardLoadReconcileLoop()).toBeUndefined()
  })

  it("starts when the card is on, loading off, and stops cleanly", async () => {
    mockConfig.load.enabled = false
    const loop = startCardLoadReconcileLoop()
    expect(loop).toBeDefined()
    await loop?.stop()
  })
})
