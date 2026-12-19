import { JmdDisplayRate, SECS_PER_DAY } from "@config"

import { baseLogger } from "@services/logger"

// JMD per 1 USD at which a cashout settles: the ERPNext Currency Exchange
// record written by the weekly NCB scrape (buying side). When
// `jmdDisplayRate.useCashoutRate` is on, every JMD display price is derived
// from this one number instead of the market feed, so a JMD balance, a
// JMD-typed send or invoice and a cashout all quote the same rate.
//
// Price lookups sit on payment paths, so they must not wait on ERPNext or
// Redis:
//  - each process keeps the last rate it read and serves it immediately,
//    re-reading in the background once it is older than `refreshSeconds`;
//  - the last rate is also kept in Redis, so a process that starts, or whose
//    own reads fail, while ERPNext is down serves the same rate as its
//    neighbours;
//  - only a process that has never seen a rate waits, and only briefly and
//    once per attempt. Until a rate is known there is no JMD price: the
//    caller reports the price as unavailable rather than quoting the market
//    feed, so users never see the rate flip between two sources.
//
// After the weekly change, processes pick the new rate up within
// `refreshSeconds` of each other and of cashout (which reads ERPNext live).

type KnownRate = {
  jmdPerUsd: number
  fetchedAt: number
}

export const JMD_CASHOUT_RATE_CACHE_KEY = "price:jmd:cashoutRate"
// The rate only changes weekly; keep the shared copy long enough to ride out
// a missed scrape or a long ERPNext outage.
const SHARED_TTL_SECS = (30 * SECS_PER_DAY) as Seconds
const COLD_START_WAIT_MS = 3_000
const SHARED_READ_WAIT_MS = 1_000
const RETRY_AFTER_FAILURE_MS = 30_000
// The NCB buying rate normally sits a few percent under the mid-market feed.
// A rate further away than this is treated as a bad ERPNext record (a typo, a
// wrong currency pair) and is not adopted.
const MAX_DISTANCE_FROM_MARKET = 0.15

// ERPNext, Redis and the price client are loaded on first use, so with the
// switch off this module adds nothing to the processes (and unit tests) that
// import the price helpers.
const loadErpNext = async () => (await import("@services/frappe/ErpNext")).default
const loadSharedCache = async () =>
  (await import("@services/cache/redis-cache")).RedisCacheService()
const loadPriceService = async () => (await import("@services/price")).PriceService()

let known: KnownRate | undefined
let refreshing: Promise<KnownRate | undefined> | undefined
let lastFailureAt = 0
let coldWait: { attempt: Promise<unknown>; done: Promise<unknown> } | undefined

const logger = baseLogger.child({ module: "jmd-cashout-rate" })

const isUsableRate = (rate: unknown): rate is number =>
  typeof rate === "number" && Number.isFinite(rate) && rate > 0

const within = <T>(ms: number, work: Promise<T>): Promise<T | undefined> => {
  let timer: NodeJS.Timeout | undefined
  const giveUp = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), ms)
  })
  return Promise.race([work, giveUp]).finally(() => clearTimeout(timer))
}

// Never let an older value replace a newer one, whichever source it came from.
const adopt = (candidate: KnownRate | undefined): void => {
  if (!candidate) return
  if (known && known.fetchedAt >= candidate.fetchedAt) return
  if (known && known.jmdPerUsd !== candidate.jmdPerUsd) {
    logger.info(
      { from: known.jmdPerUsd, to: candidate.jmdPerUsd },
      "JMD cashout rate used for display prices changed",
    )
  }
  known = candidate
}

const readShared = async (): Promise<KnownRate | undefined> => {
  try {
    const sharedCache = await loadSharedCache()
    const shared = await within(
      SHARED_READ_WAIT_MS,
      sharedCache.get<KnownRate>({ key: JMD_CASHOUT_RATE_CACHE_KEY }),
    )
    if (!shared || shared instanceof Error) return undefined
    if (!isUsableRate(shared.jmdPerUsd) || !isUsableRate(shared.fetchedAt)) {
      return undefined
    }
    return { jmdPerUsd: shared.jmdPerUsd, fetchedAt: shared.fetchedAt }
  } catch (err) {
    logger.warn({ err }, "could not read the shared JMD cashout rate")
    return undefined
  }
}

// Fire and forget: a slow Redis must not hold up the next ERPNext read.
const share = (rate: KnownRate): void => {
  loadSharedCache()
    .then((sharedCache) =>
      sharedCache.set<KnownRate>({
        key: JMD_CASHOUT_RATE_CACHE_KEY,
        value: rate,
        ttlSecs: SHARED_TTL_SECS,
      }),
    )
    .then((saved) => {
      if (saved instanceof Error) {
        logger.warn({ err: saved }, "could not share the JMD cashout rate in Redis")
      }
    })
    .catch((err) => logger.warn({ err }, "could not share the JMD cashout rate in Redis"))
}

// Mid-market JMD per USD from the price feed, for the plausibility check only.
// `undefined` when the feed cannot say; the check is then skipped.
const marketJmdPerUsd = async (): Promise<number | undefined> => {
  try {
    const priceService = await loadPriceService()
    const perCent = await within(
      COLD_START_WAIT_MS,
      priceService.getUsdCentRealTimePrice({
        displayCurrency: "JMD" as DisplayCurrency,
      }),
    )
    if (!perCent || perCent instanceof Error) return undefined
    const perUsd = perCent.price * 100
    return isUsableRate(perUsd) ? perUsd : undefined
  } catch {
    return undefined
  }
}

const readFromErp = async (): Promise<KnownRate | undefined> => {
  try {
    const ErpNext = await loadErpNext()
    if (!ErpNext) {
      logger.error("jmdDisplayRate.useCashoutRate is on but ERPNext is not configured")
      return undefined
    }

    const rate = await ErpNext.getCashoutExchangeRate()
    if (rate instanceof Error) {
      logger.warn({ err: rate }, "could not read the JMD cashout rate from ERPNext")
      return undefined
    }

    // JMDAmount carries the rate as cents with 2 decimals, so 4 decimals of
    // dollars is the exact value a cashout offer locks in.
    const jmdPerUsd = Number(rate.asDollars(4))
    if (!isUsableRate(jmdPerUsd)) {
      logger.error({ jmdPerUsd }, "ERPNext returned an unusable JMD cashout rate")
      return undefined
    }

    if (jmdPerUsd !== known?.jmdPerUsd) {
      const market = await marketJmdPerUsd()
      if (market && Math.abs(jmdPerUsd - market) / market > MAX_DISTANCE_FROM_MARKET) {
        logger.error(
          { jmdPerUsd, market, keeping: known?.jmdPerUsd },
          "JMD cashout rate in ERPNext is implausibly far from the market rate; not using it for display prices",
        )
        return undefined
      }
    }

    const fresh = { jmdPerUsd, fetchedAt: Date.now() }
    adopt(fresh)
    share(fresh)
    return fresh
  } catch (err) {
    logger.warn({ err }, "unexpected error refreshing the JMD cashout rate")
    return undefined
  }
}

// Single flight: one ERPNext read at a time per process, and after a failed
// read no new one for RETRY_AFTER_FAILURE_MS. A process whose own read failed
// takes whatever newer rate a neighbour has shared.
const refresh = (): Promise<KnownRate | undefined> => {
  if (refreshing) return refreshing
  if (Date.now() - lastFailureAt < RETRY_AFTER_FAILURE_MS) {
    return Promise.resolve(undefined)
  }

  const attempt: Promise<KnownRate | undefined> = readFromErp()
    .then(async (rate) => {
      if (rate) {
        lastFailureAt = 0
        return rate
      }
      lastFailureAt = Date.now()
      adopt(await readShared())
      return undefined
    })
    .catch(() => undefined)
    .finally(() => {
      if (refreshing === attempt) refreshing = undefined
    })
  refreshing = attempt
  return attempt
}

const isFresh = (rate: KnownRate): boolean =>
  Date.now() - rate.fetchedAt < JmdDisplayRate.refreshSeconds * 1000

export const usesJmdCashoutRate = (): boolean => JmdDisplayRate.useCashoutRate

/**
 * JMD per 1 USD to price JMD display amounts with. `undefined` when the switch
 * is off, or when it is on and no cashout rate has been readable yet (the
 * caller then has no JMD price).
 */
export const getJmdPerUsdCashoutRate = async (): Promise<number | undefined> => {
  if (!JmdDisplayRate.useCashoutRate) return undefined

  if (!known) adopt(await readShared())

  if (known) {
    // Serve what we have; top it up in the background when it is due.
    if (!isFresh(known)) refresh()
    return known.jmdPerUsd
  }

  // Never seen a rate. Wait for the read in flight, but only one bounded wait
  // per read, shared by everyone asking meanwhile: once it has run out, later
  // callers return at once while ERPNext keeps hanging.
  const attempt = refresh()
  if (coldWait?.attempt !== attempt) {
    coldWait = { attempt, done: within(COLD_START_WAIT_MS, attempt) }
  }
  await coldWait.done

  const landed = known as KnownRate | undefined
  if (landed) return landed.jmdPerUsd

  logger.warn("no JMD cashout rate available yet; JMD prices are unavailable")
  return undefined
}

export const resetJmdCashoutRateForTests = () => {
  known = undefined
  refreshing = undefined
  lastFailureAt = 0
  coldWait = undefined
}
