// Factories, not automocks: an automock loads the real module first, and the real IBEX
// client opens a Redis connection on import. Nothing here may reach IBEX, the card provider
// or Redis.
jest.mock("@services/ibex/client", () => ({ __esModule: true, default: {} }))
jest.mock("@services/grid", () => ({}))
jest.mock("@services/redis", () => ({ redis: {}, redisPubSub: {}, redisCache: {} }))

import { readFileSync } from "fs"
import { join } from "path"

import {
  CashLegLoad,
  checkInvoice,
  defaultCashLegDeps,
  mintDebitInvoice,
  mintRefundInvoice,
  payDebit,
  payRefund,
  prepareCash,
} from "@app/virtual-card/load/cash-leg"
import { CardLoadCurrencyMismatchError } from "@services/grid/errors"
import { baseLogger } from "@services/logger"

import { createFakeIbex, FakeIbex } from "./fake-ibex"

const USER = "acct-user" as AccountId
const FLASH = "acct-flash"

const setup = (): FakeIbex => {
  const ibex = createFakeIbex()
  ibex.addWallet({ id: "w-user-usd", accountId: USER, currency: "USD", cents: 2000 })
  ibex.addWallet({ id: "w-user-usdt", accountId: USER, currency: "USDT", cents: 5000 })
  ibex.addWallet({ id: "w-flash-usd", accountId: FLASH, currency: "USD", cents: 100000 })
  ibex.addWallet({
    id: "w-flash-usdt",
    accountId: FLASH,
    currency: "USDT",
    cents: 100000,
  })
  ibex.setBankOwner("w-flash-usd")
  return ibex
}

const usdtLoad = (
  over: Partial<CashLegLoad> = {},
): CashLegLoad & { accountId: string } => ({
  accountId: "acc-user",
  loadId: "load-0001",
  amountCents: 300,
  currency: "USDT",
  userWalletId: "w-user-usdt",
  flashWalletId: "w-flash-usdt",
  ...over,
})

const mintOk = async (ibex: FakeIbex, load: CashLegLoad = usdtLoad()) => {
  const minted = await mintDebitInvoice(load, ibex)
  if (minted instanceof Error) throw minted
  return minted
}

describe("prepareCash", () => {
  it("on the usdt route picks both USDT wallets and reads the USDT cash", async () => {
    const ibex = setup()
    expect(await prepareCash({ accountId: USER }, ibex)).toEqual({
      route: "usdt",
      currency: "USDT",
      userWalletId: "w-user-usdt",
      flashWalletId: "w-flash-usdt",
      cashCents: 5000,
    })
  })

  it("on the legacy route uses the USD wallet even when a USDT wallet exists", async () => {
    const ibex = setup()
    ibex.setRoute("legacy_usd")
    expect(await prepareCash({ accountId: USER }, ibex)).toEqual({
      route: "legacy_usd",
      currency: "USD",
      userWalletId: "w-user-usd",
      flashWalletId: "w-flash-usd",
      cashCents: 2000,
    })
  })

  it("refuses a currency mismatch with zero mints", async () => {
    const ibex = setup()
    ibex.setRoute("legacy_usd")
    ibex.setBankOwner("w-flash-usdt")
    const result = await prepareCash({ accountId: USER }, ibex)
    expect(result).toBeInstanceOf(CardLoadCurrencyMismatchError)
    expect(ibex.counts.mints).toBe(0)
    expect(ibex.counts.pays).toBe(0)
  })

  it("refuses the legacy route for an account with only a USDT wallet", async () => {
    const ibex = createFakeIbex()
    ibex.addWallet({ id: "w-user-usdt", accountId: USER, currency: "USDT", cents: 5000 })
    ibex.addWallet({ id: "w-flash-usd", accountId: FLASH, currency: "USD", cents: 0 })
    ibex.setBankOwner("w-flash-usd")
    ibex.setRoute("legacy_usd")
    expect(await prepareCash({ accountId: USER }, ibex)).toBeInstanceOf(
      CardLoadCurrencyMismatchError,
    )
    expect(ibex.counts.mints).toBe(0)
  })

  it("returns the resolver's error mid-migration", async () => {
    const ibex = setup()
    const blocked = new Error("migration in flight")
    ibex.setRoute(blocked)
    expect(await prepareCash({ accountId: USER }, ibex)).toBe(blocked)
  })

  it("rounds the cash down to whole cents", async () => {
    const ibex = setup()
    ibex.setMicros("w-user-usdt", 12349999)
    const prepared = await prepareCash({ accountId: USER }, ibex)
    expect(prepared).toMatchObject({ cashCents: 1234 })
  })
})

describe("debit and refund", () => {
  it("the debit moves the amount to the Flash wallet", async () => {
    const ibex = setup()
    const minted = await mintOk(ibex)
    expect(ibex.invoices()[0]).toMatchObject({
      destination: "w-flash-usdt",
      memo: "Visa card load",
      micros: 300 * 10000,
    })
    expect(minted.paymentHash).toBe(ibex.invoices()[0].hash)
    const paid = await payDebit({ load: usdtLoad(), bolt11: minted.bolt11 }, ibex)
    expect(paid).toEqual({ kind: "succeeded", transactionId: "ibex-tx-1" })
    expect(ibex.cents("w-user-usdt")).toBe(4700)
    expect(ibex.cents("w-flash-usdt")).toBe(100300)
    expect(await checkInvoice({ paymentHash: minted.paymentHash }, ibex)).toBe("settled")
  })

  it("the refund moves the amount back on the legacy USD wallets", async () => {
    const ibex = setup()
    const load = usdtLoad({
      currency: "USD",
      userWalletId: "w-user-usd",
      flashWalletId: "w-flash-usd",
    })
    const debit = await mintOk(ibex, load)
    expect(await payDebit({ load, bolt11: debit.bolt11 }, ibex)).toMatchObject({
      kind: "succeeded",
    })
    const refund = await mintRefundInvoice(load, ibex)
    if (refund instanceof Error) throw refund
    expect(ibex.invoices()[1]).toMatchObject({
      destination: "w-user-usd",
      memo: "Visa card load returned",
    })
    expect(await payRefund({ load, bolt11: refund.bolt11 }, ibex)).toMatchObject({
      kind: "succeeded",
    })
    expect(ibex.cents("w-user-usd")).toBe(2000)
    expect(ibex.cents("w-flash-usd")).toBe(100000)
  })

  it("a paid invoice cannot be paid twice", async () => {
    const ibex = setup()
    const minted = await mintOk(ibex)
    await payDebit({ load: usdtLoad(), bolt11: minted.bolt11 }, ibex)
    const again = await payDebit({ load: usdtLoad(), bolt11: minted.bolt11 }, ibex)
    expect(again.kind).not.toBe("succeeded")
    expect(ibex.cents("w-user-usdt")).toBe(4700)
  })

  it("a mint error returns an error and pays nothing", async () => {
    const ibex = setup()
    ibex.nextMint("throw")
    expect(await mintDebitInvoice(usdtLoad(), ibex)).toBeInstanceOf(Error)
    expect(ibex.counts.pays).toBe(0)
  })
})

describe("payment splits never touch a load", () => {
  it("the refund is minted for the full amount on the user's real wallet, never a split shadow", async () => {
    const ibex = setup()
    const load = usdtLoad()
    const debit = await mintOk(ibex, load)
    await payDebit({ load, bolt11: debit.bolt11 }, ibex)
    const refund = await mintRefundInvoice(load, ibex)
    if (refund instanceof Error) throw refund
    const [debitInvoice, refundInvoice] = ibex.invoices()
    expect(debitInvoice.destination).toBe(load.flashWalletId)
    expect(refundInvoice.destination).toBe(load.userWalletId)
    expect(refundInvoice.micros).toBe(load.amountCents * 10000)
    expect(await payRefund({ load, bolt11: refund.bolt11 }, ibex)).toMatchObject({
      kind: "succeeded",
    })
    expect(ibex.cents("w-user-usdt")).toBe(5000)
  })

  it("the cash leg never mints through the split receive account", () => {
    const source = readFileSync(
      join(__dirname, "../../../../../src/app/virtual-card/load/cash-leg.ts"),
      "utf8",
    )
    expect(source).not.toMatch(/receiveAccountFor|payment-splits/)
  })
})

describe("pay outcomes", () => {
  const payOnce = async (ibex: FakeIbex) => {
    const minted = await mintOk(ibex)
    return payDebit({ load: usdtLoad(), bolt11: minted.bolt11 }, ibex)
  }

  it("a definite FAILED status is failed and moves nothing", async () => {
    const ibex = setup()
    ibex.nextPay("failed")
    expect(await payOnce(ibex)).toEqual({ kind: "failed" })
    expect(ibex.cents("w-user-usdt")).toBe(5000)
  })

  it("Pending is unknown", async () => {
    const ibex = setup()
    ibex.nextPay("pending")
    expect(await payOnce(ibex)).toEqual({ kind: "unknown" })
  })

  it("rate limited then succeeded is succeeded", async () => {
    const ibex = setup()
    ibex.nextPay("rateLimited")
    expect(await payOnce(ibex)).toMatchObject({ kind: "succeeded" })
    expect(ibex.counts.pays).toBe(2)
    expect(ibex.cents("w-user-usdt")).toBe(4700)
  })

  it("rate limited three times is failed after three attempts", async () => {
    const ibex = setup()
    ibex.nextPay("rateLimited")
    ibex.nextPay("rateLimited")
    ibex.nextPay("rateLimited")
    expect(await payOnce(ibex)).toEqual({ kind: "failed" })
    expect(ibex.counts.pays).toBe(3)
    expect(ibex.cents("w-user-usdt")).toBe(5000)
  })

  it("a throw after paying is unknown, and the check by hash finds it settled", async () => {
    const ibex = setup()
    ibex.nextPay("throwAfterPaying")
    const minted = await mintOk(ibex)
    expect(await payDebit({ load: usdtLoad(), bolt11: minted.bolt11 }, ibex)).toEqual({
      kind: "unknown",
    })
    expect(await checkInvoice({ paymentHash: minted.paymentHash }, ibex)).toBe("settled")
  })

  it("a throw before paying is unknown", async () => {
    const ibex = setup()
    ibex.nextPay("throwBeforePaying")
    expect(await payOnce(ibex)).toEqual({ kind: "unknown" })
    expect(ibex.cents("w-user-usdt")).toBe(5000)
  })

  it("any other returned error is unknown (short balance)", async () => {
    const ibex = setup()
    ibex.setMicros("w-user-usdt", 100)
    expect(await payOnce(ibex)).toEqual({ kind: "unknown" })
  })
})

describe("checkInvoice", () => {
  it("an open invoice is unknown, never unpaid", async () => {
    const ibex = setup()
    const minted = await mintOk(ibex)
    expect(await checkInvoice({ paymentHash: minted.paymentHash }, ibex)).toBe("unknown")
  })

  it("a purged paid invoice is unknown, never settled or unpaid", async () => {
    const ibex = setup()
    const minted = await mintOk(ibex)
    await payDebit({ load: usdtLoad(), bolt11: minted.bolt11 }, ibex)
    ibex.purge(minted.paymentHash)
    expect(await checkInvoice({ paymentHash: minted.paymentHash }, ibex)).toBe("unknown")
  })

  it("an expired invoice cannot be paid and checks as unknown", async () => {
    const ibex = setup()
    const minted = await mintOk(ibex)
    ibex.setNow(new Date("2026-12-11T12:01:01.000Z"))
    expect(
      (await payDebit({ load: usdtLoad(), bolt11: minted.bolt11 }, ibex)).kind,
    ).not.toBe("succeeded")
    expect(await checkInvoice({ paymentHash: minted.paymentHash }, ibex)).toBe("unknown")
  })

  it("a 404 or a thrown error is unknown", async () => {
    const ibex = setup()
    const minted = await mintOk(ibex)
    await payDebit({ load: usdtLoad(), bolt11: minted.bolt11 }, ibex)
    ibex.nextCheck("notFound")
    expect(await checkInvoice({ paymentHash: minted.paymentHash }, ibex)).toBe("unknown")
    ibex.nextCheck("throw")
    expect(await checkInvoice({ paymentHash: minted.paymentHash }, ibex)).toBe("unknown")
    expect(await checkInvoice({ paymentHash: minted.paymentHash }, ibex)).toBe("settled")
  })
})

describe("guards", () => {
  it("the real dependencies throw under jest", () => {
    expect(defaultCashLegDeps).toThrow("real IBEX deps in a test")
  })

  it("no log line holds a bolt11", async () => {
    const lines: unknown[] = []
    const capture = {
      info: (...args: unknown[]) => lines.push(args),
      warn: (...args: unknown[]) => lines.push(args),
      error: (...args: unknown[]) => lines.push(args),
      debug: (...args: unknown[]) => lines.push(args),
    }
    const child = jest.spyOn(baseLogger, "child").mockReturnValue(capture as never)
    try {
      const ibex = setup()
      const minted = await mintOk(ibex)
      await payDebit({ load: usdtLoad(), bolt11: minted.bolt11 }, ibex)
      ibex.nextPay("pending")
      const second = await mintOk(ibex)
      await payDebit({ load: usdtLoad(), bolt11: second.bolt11 }, ibex)
      ibex.nextPay("throwBeforePaying")
      const refund = await mintRefundInvoice(usdtLoad(), ibex)
      if (refund instanceof Error) throw refund
      await payRefund({ load: usdtLoad(), bolt11: refund.bolt11 }, ibex)
      expect(lines.length).toBeGreaterThan(0)
      const text = JSON.stringify(lines)
      for (const invoice of ibex.invoices()) expect(text).not.toContain(invoice.bolt11)
      expect(text).not.toContain("lnbc")
    } finally {
      child.mockRestore()
    }
  })
})
