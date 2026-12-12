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
import { resolveCardLoad } from "@app/virtual-card/load/resolve"
import { baseLogger } from "@services/logger"

import {
  createLoadHarness,
  LoadHarness,
  REVIEW_AFTER_MS,
  testGridConfig,
} from "./memory-load-store"

const mockConfig = testGridConfig()

const SECRET_KEY = "clientkey-SECRET-7f3a9c"
const EMAIL = "jane.public@example.com"
const LEGAL_NAME = "Jane Quincy Public"
const PHONE = "+18765550100"

const capture = () => {
  const lines: unknown[] = []
  const logger = {
    info: (...args: unknown[]) => lines.push(args),
    warn: (...args: unknown[]) => lines.push(args),
    error: (...args: unknown[]) => lines.push(args),
    debug: (...args: unknown[]) => lines.push(args),
    child: () => logger,
  }
  const spy = jest.spyOn(baseLogger, "child").mockReturnValue(logger as never)
  return { lines, restore: () => spy.mockRestore() }
}

const load = async (h: LoadHarness, clientKey: string, amountCents = 300) => {
  const result = await loadVirtualCard({
    account: h.account,
    amountCents,
    clientKey,
    deps: h.deps,
  })
  if (result instanceof Error) throw result
  return result.load
}

describe("card load logging", () => {
  it("never logs or raises a bolt11, a client key or anything about the person", async () => {
    const { lines, restore } = capture()
    try {
      const h = createLoadHarness()
      Object.assign(h.account, {
        email: EMAIL,
        legalName: LEGAL_NAME,
        phone: PHONE,
        username: LEGAL_NAME,
      })
      // Credited, refunded with a failed round, a rail 401, an unknown credit, a lost
      // write after a pay, a review by the reconciler and a resolve by hand.
      await load(h, `${SECRET_KEY}-1`)
      h.rail.next("unauthorized")
      h.ibex.nextPay("pending")
      h.ibex.nextPay("failed")
      await load(h, `${SECRET_KEY}-2`)
      h.clock.advance(3 * 60 * 1000)
      await reconcileCardLoads({ now: h.clock.now, deps: h.deps })
      h.rail.next("timeout")
      const open = await load(h, `${SECRET_KEY}-3`)
      h.clock.advance(REVIEW_AFTER_MS + 60 * 1000)
      await reconcileCardLoads({ now: h.clock.now, deps: h.deps })
      await resolveCardLoad({
        loadId: open.loadId,
        outcome: "not-credited",
        deps: h.deps,
      })
      h.clock.set(new Date("2026-12-12T12:00:00.000Z"))
      h.store.failTransition((t) => t.set.state === "DEBITED")
      const lost: CardLoad = await load(h, `${SECRET_KEY}-4`)
      expect(lost.state).toBe("NEEDS_REVIEW")

      expect(lines.length).toBeGreaterThan(10)
      expect(h.events.length).toBeGreaterThan(3)
      const text = JSON.stringify(lines) + JSON.stringify(h.events)
      for (const invoice of h.ibex.invoices()) expect(text).not.toContain(invoice.bolt11)
      for (const forbidden of [
        "lnbc",
        SECRET_KEY,
        EMAIL,
        LEGAL_NAME,
        PHONE,
        "Authorization",
        "Bearer",
        "Basic ",
        "preimage",
      ]) {
        expect(text).not.toContain(forbidden)
      }
      // What may be logged is there.
      expect(text).toContain(open.loadId)
      expect(text).toContain("paymentHash")
    } finally {
      restore()
    }
  })
})
