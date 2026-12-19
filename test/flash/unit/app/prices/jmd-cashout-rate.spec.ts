// With jmdDisplayRate.useCashoutRate on, every JMD display price is derived
// from the cashout settlement rate (ERPNext, weekly NCB buying rate) instead of
// the market JMD feed. These specs pin the units of that override and the
// rules that keep price lookups from ever waiting on, or flipping with, ERPNext.

const mockSwitch = { useCashoutRate: true, refreshSeconds: 60 }
jest.mock("@config", () => ({
  ...jest.requireActual("@config"),
  get JmdDisplayRate() {
    return mockSwitch
  },
}))

const mockGetCashoutExchangeRate = jest.fn()
jest.mock("@services/frappe/ErpNext", () => ({
  __esModule: true,
  default: { getCashoutExchangeRate: () => mockGetCashoutExchangeRate() },
}))

const mockRedis = new Map<string, unknown>()
const mockRedisDown = { value: false }
const mockRedisHung = { value: false }
jest.mock("@services/cache/redis-cache", () => ({
  RedisCacheService: () => ({
    get: async ({ key }: { key: string }) =>
      mockRedisHung.value ? new Promise(() => undefined) : mockRedisGet(key),
    set: async ({ key, value }: { key: string; value: unknown }) => {
      if (mockRedisHung.value) return new Promise(() => undefined)
      if (mockRedisDown.value) return new Error("redis down")
      mockRedis.set(key, value)
      return value
    },
  }),
}))
const mockRedisGet = (key: string) =>
  mockRedisDown.value || !mockRedis.has(key) ? new Error("miss") : mockRedis.get(key)

const mockLocal = new Map<string, unknown>()
jest.mock("@services/cache/local-cache", () => ({
  LocalCacheService: () => ({
    get: async ({ key }: { key: string }) =>
      mockLocal.has(key) ? mockLocal.get(key) : new Error("miss"),
    set: async ({ key, value }: { key: string; value: unknown }) => {
      mockLocal.set(key, value)
      return value
    },
  }),
}))

const mockSatRealTimePrice = jest.fn()
const mockUsdCentRealTimePrice = jest.fn()
jest.mock("@services/price", () => ({
  PriceService: () => ({
    getSatRealTimePrice: (args: unknown) => mockSatRealTimePrice(args),
    getUsdCentRealTimePrice: (args: unknown) => mockUsdCentRealTimePrice(args),
  }),
}))

import { JMDAmount } from "@domain/shared"
import { PriceNotAvailableError } from "@domain/price"
import { ExchangeRateQueryError } from "@services/frappe/errors"

import {
  getCurrentPriceAsDisplayPriceRatio,
  getCurrentSatPrice,
  getCurrentUsdCentPrice,
} from "@app/prices/get-current-price"
import {
  JMD_CASHOUT_RATE_CACHE_KEY,
  getJmdPerUsdCashoutRate,
  resetJmdCashoutRateForTests,
} from "@app/prices/jmd-cashout-rate"

const JMD = "JMD" as DisplayCurrency
const USD = "USD" as DisplayCurrency

const ncbRate = (rate: number) => {
  const amount = JMDAmount.dollars(rate)
  if (amount instanceof Error) throw amount
  return amount
}

// BTC at $100,000 => 0.001 USD per sat; market JMD feed at 158.35 JMD per USD.
const USD_PER_SAT = 0.001
const MARKET_JMD_PER_USD = 158.35
const marketPrice = (price: number, currency: DisplayCurrency) => ({
  timestamp: new Date(),
  price,
  currency,
})

const flushBackgroundWork = () => new Promise((resolve) => setImmediate(resolve))

beforeEach(() => {
  jest.useFakeTimers({ doNotFake: ["nextTick", "setImmediate"] })
  jest.setSystemTime(new Date("2026-12-19T12:00:00Z"))
  resetJmdCashoutRateForTests()
  mockRedis.clear()
  mockLocal.clear()
  mockRedisDown.value = false
  mockRedisHung.value = false
  mockSwitch.useCashoutRate = true
  mockSwitch.refreshSeconds = 60
  mockGetCashoutExchangeRate.mockReset()
  mockSatRealTimePrice.mockReset()
  mockUsdCentRealTimePrice.mockReset()

  mockGetCashoutExchangeRate.mockResolvedValue(ncbRate(152.9))
  mockSatRealTimePrice.mockImplementation(
    async ({ displayCurrency }: { displayCurrency: DisplayCurrency }) =>
      displayCurrency === USD
        ? marketPrice(USD_PER_SAT, USD)
        : marketPrice(USD_PER_SAT * MARKET_JMD_PER_USD, displayCurrency),
  )
  mockUsdCentRealTimePrice.mockImplementation(
    async ({ displayCurrency }: { displayCurrency: DisplayCurrency }) =>
      marketPrice(
        displayCurrency === USD ? 0.01 : MARKET_JMD_PER_USD / 100,
        displayCurrency,
      ),
  )
})

afterEach(() => {
  jest.useRealTimers()
})

describe("JMD display prices at the cashout rate", () => {
  it("prices a US cent at the NCB rate, without asking the price feed", async () => {
    // the first read checks the new rate against the feed once; pricing does not
    await getJmdPerUsdCashoutRate()
    mockUsdCentRealTimePrice.mockClear()

    const price = await getCurrentUsdCentPrice({ currency: JMD })
    if (price instanceof Error) throw price

    // 152.90 JMD per USD => 1.529 JMD per US cent
    expect(price.price).toBeCloseTo(1.529, 10)
    expect(price.currency).toBe(JMD)
    expect(mockUsdCentRealTimePrice).not.toHaveBeenCalled()
    expect(mockSatRealTimePrice).not.toHaveBeenCalled()
  })

  it("prices a sat as market BTC/USD converted at the NCB rate", async () => {
    const price = await getCurrentSatPrice({ currency: JMD })
    if (price instanceof Error) throw price

    expect(price.price).toBeCloseTo(USD_PER_SAT * 152.9, 10)
    expect(price.currency).toBe(JMD)
    expect(mockSatRealTimePrice).toHaveBeenCalledTimes(1)
    expect(mockSatRealTimePrice).toHaveBeenCalledWith({ displayCurrency: USD })
  })

  it("gives the BTC and USD wallets the same JMD-per-USD rate", async () => {
    const perSat = await getCurrentSatPrice({ currency: JMD })
    const perCent = await getCurrentUsdCentPrice({ currency: JMD })
    if (perSat instanceof Error || perCent instanceof Error) throw new Error("price")

    expect(perSat.price / USD_PER_SAT).toBeCloseTo(perCent.price * 100, 8)
  })

  it("feeds the display price ratio used when recording payments", async () => {
    const ratio = await getCurrentPriceAsDisplayPriceRatio({ currency: JMD })
    if (ratio instanceof Error) throw ratio

    // 1,000 sats = $1.00 = J$152.90 = 15,290 JMD cents
    const display = ratio.convertFromWallet({ amount: 1000n, currency: "BTC" })
    expect(display.amountInMinor).toBe(15290n)
  })

  it("keeps the full precision a cashout offer would lock in", async () => {
    mockGetCashoutExchangeRate.mockResolvedValue(ncbRate(152.2345))
    expect(await getJmdPerUsdCashoutRate()).toBe(152.2345)
  })

  it("leaves every other currency on the market feed", async () => {
    const price = await getCurrentUsdCentPrice({ currency: "EUR" as DisplayCurrency })
    if (price instanceof Error) throw price

    expect(mockUsdCentRealTimePrice).toHaveBeenCalledWith({ displayCurrency: "EUR" })
    expect(mockGetCashoutExchangeRate).not.toHaveBeenCalled()
  })

  it("returns the BTC/USD failure instead of flipping to the market JMD feed", async () => {
    mockSatRealTimePrice.mockResolvedValue(new PriceNotAvailableError())

    const price = await getCurrentSatPrice({ currency: JMD })

    expect(price).toBeInstanceOf(PriceNotAvailableError)
    expect(mockSatRealTimePrice).not.toHaveBeenCalledWith({ displayCurrency: JMD })
  })
})

describe("with the switch off", () => {
  it("uses the market feed for JMD and never reads ERPNext or Redis", async () => {
    mockSwitch.useCashoutRate = false
    mockRedis.set(JMD_CASHOUT_RATE_CACHE_KEY, { jmdPerUsd: 152.9, fetchedAt: Date.now() })

    const price = await getCurrentUsdCentPrice({ currency: JMD })
    if (price instanceof Error) throw price

    expect(price.price).toBeCloseTo(MARKET_JMD_PER_USD / 100, 10)
    expect(mockGetCashoutExchangeRate).not.toHaveBeenCalled()
    expect(await getJmdPerUsdCashoutRate()).toBeUndefined()
  })
})

describe("reading the cashout rate", () => {
  it("reads ERPNext once and serves the remembered rate afterwards", async () => {
    expect(await getJmdPerUsdCashoutRate()).toBe(152.9)
    expect(await getJmdPerUsdCashoutRate()).toBe(152.9)
    expect(await getJmdPerUsdCashoutRate()).toBe(152.9)

    expect(mockGetCashoutExchangeRate).toHaveBeenCalledTimes(1)
    expect(mockRedis.get(JMD_CASHOUT_RATE_CACHE_KEY)).toEqual({
      jmdPerUsd: 152.9,
      fetchedAt: Date.now(),
    })
  })

  it("shares one ERPNext read between concurrent first callers", async () => {
    const rates = await Promise.all([
      getJmdPerUsdCashoutRate(),
      getJmdPerUsdCashoutRate(),
      getJmdPerUsdCashoutRate(),
    ])

    expect(rates).toEqual([152.9, 152.9, 152.9])
    expect(mockGetCashoutExchangeRate).toHaveBeenCalledTimes(1)
  })

  it("serves the old rate at once when due, and picks up Monday's rate behind it", async () => {
    expect(await getJmdPerUsdCashoutRate()).toBe(152.9)

    mockGetCashoutExchangeRate.mockResolvedValue(ncbRate(153.4))
    jest.advanceTimersByTime(61_000)

    expect(await getJmdPerUsdCashoutRate()).toBe(152.9)
    await flushBackgroundWork()
    expect(await getJmdPerUsdCashoutRate()).toBe(153.4)
    expect(mockGetCashoutExchangeRate).toHaveBeenCalledTimes(2)
  })

  it("does not wait on a hung ERPNext once it has a rate", async () => {
    expect(await getJmdPerUsdCashoutRate()).toBe(152.9)

    mockGetCashoutExchangeRate.mockReturnValue(new Promise(() => undefined))
    jest.advanceTimersByTime(61_000)

    expect(await getJmdPerUsdCashoutRate()).toBe(152.9)
    await flushBackgroundWork()
    expect(await getJmdPerUsdCashoutRate()).toBe(152.9)
    await flushBackgroundWork()
    // single flight: the hung read is not stacked
    expect(mockGetCashoutExchangeRate).toHaveBeenCalledTimes(2)
  })

  it("keeps the last rate through an ERPNext outage and backs off between retries", async () => {
    expect(await getJmdPerUsdCashoutRate()).toBe(152.9)

    mockGetCashoutExchangeRate.mockResolvedValue(new ExchangeRateQueryError("down"))
    jest.advanceTimersByTime(61_000)

    expect(await getJmdPerUsdCashoutRate()).toBe(152.9)
    await flushBackgroundWork()
    expect(mockGetCashoutExchangeRate).toHaveBeenCalledTimes(2)

    // inside the back-off window: served from memory, ERPNext left alone
    jest.advanceTimersByTime(10_000)
    expect(await getJmdPerUsdCashoutRate()).toBe(152.9)
    await flushBackgroundWork()
    expect(mockGetCashoutExchangeRate).toHaveBeenCalledTimes(2)

    // after it: one more attempt, still the old rate while ERPNext is down
    jest.advanceTimersByTime(30_000)
    expect(await getJmdPerUsdCashoutRate()).toBe(152.9)
    await flushBackgroundWork()
    expect(mockGetCashoutExchangeRate).toHaveBeenCalledTimes(3)

    // a full day later the price is still the last NCB rate, not the market feed
    jest.advanceTimersByTime(24 * 60 * 60 * 1000)
    const price = await getCurrentUsdCentPrice({ currency: JMD })
    if (price instanceof Error) throw price
    expect(price.price).toBeCloseTo(1.529, 10)
  })

  it("a process starting while ERPNext is down uses the rate its neighbours saved", async () => {
    mockRedis.set(JMD_CASHOUT_RATE_CACHE_KEY, {
      jmdPerUsd: 152.9,
      fetchedAt: Date.now() - 3 * 24 * 60 * 60 * 1000,
    })
    mockGetCashoutExchangeRate.mockResolvedValue(new ExchangeRateQueryError("down"))

    expect(await getJmdPerUsdCashoutRate()).toBe(152.9)
  })

  it("has no JMD price, rather than the market feed, until a rate is readable", async () => {
    mockGetCashoutExchangeRate.mockResolvedValue(new ExchangeRateQueryError("down"))

    expect(await getCurrentUsdCentPrice({ currency: JMD })).toBeInstanceOf(
      PriceNotAvailableError,
    )
    expect(await getCurrentSatPrice({ currency: JMD })).toBeInstanceOf(
      PriceNotAvailableError,
    )
    expect(mockSatRealTimePrice).not.toHaveBeenCalledWith({ displayCurrency: JMD })

    // ERPNext comes back: after the back-off JMD prices appear, at the NCB rate
    mockGetCashoutExchangeRate.mockResolvedValue(ncbRate(152.9))
    jest.advanceTimersByTime(31_000)
    const price = await getCurrentUsdCentPrice({ currency: JMD })
    if (price instanceof Error) throw price
    expect(price.price).toBeCloseTo(1.529, 10)
  })

  it("waits at most 3 seconds, once, for a first read that hangs", async () => {
    mockGetCashoutExchangeRate.mockReturnValue(new Promise(() => undefined))

    const first = getJmdPerUsdCashoutRate()
    const concurrent = getJmdPerUsdCashoutRate()
    await flushBackgroundWork()
    jest.advanceTimersByTime(3_000)
    expect(await first).toBeUndefined()
    expect(await concurrent).toBeUndefined()

    // the read is still hanging: later callers are answered without a new wait
    const before = jest.getTimerCount()
    expect(await getJmdPerUsdCashoutRate()).toBeUndefined()
    expect(jest.getTimerCount()).toBe(before)
    expect(mockGetCashoutExchangeRate).toHaveBeenCalledTimes(1)
  })

  it("concurrent first callers all get the rate when the read lands", async () => {
    let land: (rate: JMDAmount) => void = () => undefined
    mockGetCashoutExchangeRate.mockReturnValue(
      new Promise<JMDAmount>((resolve) => (land = resolve)),
    )

    const callers = [getJmdPerUsdCashoutRate(), getJmdPerUsdCashoutRate()]
    await flushBackgroundWork()
    land(ncbRate(152.9))

    expect(await Promise.all(callers)).toEqual([152.9, 152.9])
  })

  it("does not wait on a hung Redis", async () => {
    mockRedisHung.value = true

    const pending = getJmdPerUsdCashoutRate()
    await flushBackgroundWork()
    jest.advanceTimersByTime(1_000)

    expect(await pending).toBe(152.9)
    // the hung write does not block the next refresh either
    mockGetCashoutExchangeRate.mockResolvedValue(ncbRate(153.4))
    jest.advanceTimersByTime(61_000)
    expect(await getJmdPerUsdCashoutRate()).toBe(152.9)
    await flushBackgroundWork()
    expect(await getJmdPerUsdCashoutRate()).toBe(153.4)
  })

  it("a late, older shared value never replaces a newer rate", async () => {
    mockRedis.set(JMD_CASHOUT_RATE_CACHE_KEY, {
      jmdPerUsd: 151.7,
      fetchedAt: Date.now() - 60 * 60 * 1000,
    })
    // first caller adopts the shared 151.70 and refreshes to 152.90 behind it
    expect(await getJmdPerUsdCashoutRate()).toBe(151.7)
    await flushBackgroundWork()
    expect(await getJmdPerUsdCashoutRate()).toBe(152.9)

    // an ERPNext failure re-reads the shared copy; a stale one must not win
    mockRedis.set(JMD_CASHOUT_RATE_CACHE_KEY, {
      jmdPerUsd: 151.7,
      fetchedAt: Date.now() - 60 * 60 * 1000,
    })
    mockGetCashoutExchangeRate.mockResolvedValue(new ExchangeRateQueryError("down"))
    jest.advanceTimersByTime(61_000)
    await getJmdPerUsdCashoutRate()
    await flushBackgroundWork()
    expect(await getJmdPerUsdCashoutRate()).toBe(152.9)
  })

  it("a process whose own reads fail takes the newer rate a neighbour shared", async () => {
    expect(await getJmdPerUsdCashoutRate()).toBe(152.9)

    mockGetCashoutExchangeRate.mockResolvedValue(new ExchangeRateQueryError("down"))
    jest.advanceTimersByTime(61_000)
    mockRedis.set(JMD_CASHOUT_RATE_CACHE_KEY, { jmdPerUsd: 153.4, fetchedAt: Date.now() })

    expect(await getJmdPerUsdCashoutRate()).toBe(152.9)
    await flushBackgroundWork()
    expect(await getJmdPerUsdCashoutRate()).toBe(153.4)
  })

  it("refuses a rate implausibly far from the market feed and keeps the old one", async () => {
    expect(await getJmdPerUsdCashoutRate()).toBe(152.9)

    // 15.29 saved instead of 152.90
    mockGetCashoutExchangeRate.mockResolvedValue(ncbRate(15.29))
    jest.advanceTimersByTime(61_000)
    await getJmdPerUsdCashoutRate()
    await flushBackgroundWork()

    expect(await getJmdPerUsdCashoutRate()).toBe(152.9)
    expect(mockRedis.get(JMD_CASHOUT_RATE_CACHE_KEY)).toMatchObject({ jmdPerUsd: 152.9 })
  })

  it("refuses an implausible first rate too", async () => {
    mockGetCashoutExchangeRate.mockResolvedValue(ncbRate(1529))

    expect(await getJmdPerUsdCashoutRate()).toBeUndefined()
    expect(mockRedis.has(JMD_CASHOUT_RATE_CACHE_KEY)).toBe(false)
  })

  it("accepts the rate when the market feed cannot vouch for it", async () => {
    mockUsdCentRealTimePrice.mockResolvedValue(new PriceNotAvailableError())

    expect(await getJmdPerUsdCashoutRate()).toBe(152.9)
  })

  it("still works when Redis is unavailable", async () => {
    mockRedisDown.value = true

    expect(await getJmdPerUsdCashoutRate()).toBe(152.9)
    expect(await getJmdPerUsdCashoutRate()).toBe(152.9)
    expect(mockGetCashoutExchangeRate).toHaveBeenCalledTimes(1)
  })

  it("ignores a malformed shared value", async () => {
    mockRedis.set(JMD_CASHOUT_RATE_CACHE_KEY, { jmdPerUsd: "152.9", fetchedAt: 0 })

    expect(await getJmdPerUsdCashoutRate()).toBe(152.9)
    expect(mockGetCashoutExchangeRate).toHaveBeenCalledTimes(1)
  })

  it("survives ERPNext throwing", async () => {
    mockGetCashoutExchangeRate.mockRejectedValue(new Error("boom"))

    expect(await getJmdPerUsdCashoutRate()).toBeUndefined()
  })
})
