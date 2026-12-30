import { Types } from "mongoose"

import { GridConfig } from "@config"
import { AccountStatus, effectiveAccountLevel } from "@domain/accounts"
import { CouldNotFindError } from "@domain/errors"
import { notifyOpsEvent } from "@services/alerts/ops-events"
import { gridApi } from "@services/grid"
import {
  CardFrozenError,
  CardLoadBusyError,
  CardLoadOffError,
  CardLoadCurrencyMismatchError,
  CardLoadNotAllowedError,
  CardLoadNotEnoughCashError,
  CardLoadOverLimitError,
  CardLoadTooSmallError,
  GridError,
  GridInvalidInputError,
  GridNotReadyError,
  GridUnavailableError,
} from "@services/grid/errors"
import { cardFundingRail } from "@services/grid/funding-rail"
import {
  findCardLoadByClientKey,
  findCardLoadById,
  forceCardLoadReview,
  insertCardLoad,
  listDueCardLoads,
  sumCardLoadsSince,
  takeCardLoadLease,
  transitionCardLoad,
} from "@services/mongoose/grid-card-loads"

import {
  CardLockSignal,
  dollarAccountIdOf,
  loadIssuedCard,
  withCardLock,
} from "../common"
import { buildVirtualCardState, VirtualCardState } from "../get-state"

import {
  AdvanceDeps,
  CardLoad,
  CardLoadStore,
  cardLoadLogger,
  creditKeyOf,
  driveCardLoad,
} from "./advance"
import {
  defaultCashLegDeps,
  prepareCash,
  PreparedCash,
  REAL_DEPS_IN_TEST,
} from "./cash-leg"
import { loadGate, startOfLoadDay } from "./gate"

export type IssuedCardRef = {
  cardId: string
  // Read only after the live card status passed.
  dollarAccountId: () => Promise<string | Error>
}

export type LoadDeps = AdvanceDeps & {
  lock: <T>(
    accountId: AccountId,
    fn: (signal: CardLockSignal) => Promise<T>,
  ) => Promise<T | Error>
  findIssuedCard: (accountId: AccountId) => Promise<IssuedCardRef | Error>
  getCardStatus: (cardId: string) => Promise<string | Error>
  newLoadId: () => string
  // The card state returned beside the load. Absent, or an error, leaves it out: the load
  // is the answer, the state is a convenience.
  buildState?: (account: Account) => Promise<VirtualCardState | Error>
}

export type LoadResult = { load: CardLoad; state?: VirtualCardState }

export const mongoCardLoadStore: CardLoadStore = {
  insert: insertCardLoad,
  findById: findCardLoadById,
  findByClientKey: findCardLoadByClientKey,
  transition: transitionCardLoad,
  forceReview: forceCardLoadReview,
  takeLease: takeCardLoadLease,
  listDue: listDueCardLoads,
  sumSince: sumCardLoadsSince,
}

// The real wiring. It throws under jest, so no test can reach IBEX, the provider or Mongo by
// forgetting to inject the fakes.
export const defaultLoadDeps = (): LoadDeps => {
  if (process.env.JEST_WORKER_ID !== undefined) throw new Error(REAL_DEPS_IN_TEST)
  return {
    store: mongoCardLoadStore,
    cash: defaultCashLegDeps(),
    rail: cardFundingRail,
    notify: notifyOpsEvent,
    now: () => new Date(),
    lock: withCardLock,
    findIssuedCard: async (accountId) => {
      const issued = await loadIssuedCard(accountId)
      if (issued instanceof Error) return issued
      return {
        cardId: issued.row.cardId,
        dollarAccountId: () => dollarAccountIdOf(issued.cardholder),
      }
    },
    getCardStatus: async (cardId) => {
      const card = await gridApi().getCard(cardId)
      return card instanceof Error ? card : card.status
    },
    newLoadId: () => new Types.ObjectId().toHexString(),
    buildState: (account) => buildVirtualCardState(account),
  }
}

const CLIENT_KEY = /^[A-Za-z0-9-]{8,64}$/
const REQUEST_LEASE_MS = 120 * 1000

const isClientKey = (clientKey: unknown): clientKey is string =>
  typeof clientKey === "string" && CLIENT_KEY.test(clientKey)

const withState = async (
  deps: LoadDeps,
  account: Account,
  load: CardLoad,
): Promise<LoadResult> => {
  if (deps.buildState === undefined) return { load }
  try {
    const state = await deps.buildState(account)
    return state instanceof Error ? { load } : { load, state }
  } catch {
    return { load }
  }
}

const unavailable = (error: Error): Error =>
  error instanceof GridError ? error : new GridUnavailableError("Cash is not readable")

const amountRules = (amountCents: number): Error | true => {
  const load = GridConfig.load
  if (amountCents < load.minCents) return new CardLoadTooSmallError("Below the minimum")
  if (amountCents > load.maxCents) return new CardLoadOverLimitError("Above the maximum")
  return true
}

const dailyRule = async (
  deps: LoadDeps,
  accountId: AccountId,
  amountCents: number,
  now: Date,
): Promise<Error | true> => {
  const spent = await deps.store.sumSince({ accountId, since: startOfLoadDay(now) })
  if (spent instanceof Error) return new GridUnavailableError("Loads not readable")
  const left = Math.max(0, GridConfig.load.dailyCents - spent)
  if (amountCents > left) return new CardLoadOverLimitError("Above today's limit", left)
  return true
}

const cashRule = async (
  deps: LoadDeps,
  accountId: AccountId,
  amountCents: number,
): Promise<PreparedCash | Error> => {
  const prepared = await prepareCash({ accountId }, deps.cash)
  if (prepared instanceof CardLoadCurrencyMismatchError) return prepared
  if (prepared instanceof Error) return unavailable(prepared)
  if (prepared.cashCents < amountCents) {
    return new CardLoadNotEnoughCashError("Not enough in Cash")
  }
  return prepared
}

type Locked = { value: LoadResult | Error }

// PLAN section 3, "Order of operations", steps 1 to 8.
export const loadVirtualCard = async ({
  account,
  amountCents,
  clientKey,
  deps: given,
}: {
  account: Account
  amountCents: number
  clientKey: string
  deps?: LoadDeps
}): Promise<LoadResult | Error> => {
  // 0. The card or loading off: answer before any read. The allowlist stays in the gate
  // below, after the replay, so an account taken off the list still gets its own load back.
  if (GridConfig.enabled !== true || GridConfig.load?.enabled !== true) {
    return new CardLoadOffError("Loading is off")
  }

  const deps = given ?? defaultLoadDeps()
  const accountId = account.id

  // 1. The same key already recorded: that load.
  if (isClientKey(clientKey)) {
    const known = await deps.store.findByClientKey(accountId, clientKey)
    if (!(known instanceof Error)) return withState(deps, account, known)
    if (!(known instanceof CouldNotFindError)) {
      return new GridUnavailableError("Loads not readable")
    }
  }

  // 2. The gate and the refusals, before any money moves.
  const gate = loadGate(account, deps.rail)
  if (gate instanceof Error) return gate
  if (!isClientKey(clientKey) || !Number.isInteger(amountCents)) {
    return new GridInvalidInputError("Invalid load input")
  }
  const amount = amountRules(amountCents)
  if (amount instanceof Error) return amount
  if (
    account.status !== AccountStatus.Active ||
    effectiveAccountLevel(account.level) < GridConfig.minAccountLevel ||
    account.cashoutHold
  ) {
    return new CardLoadNotAllowedError("This account cannot load the card")
  }
  const daily = await dailyRule(deps, accountId, amountCents, deps.now())
  if (daily instanceof Error) return daily

  const issued = await deps.findIssuedCard(accountId)
  if (issued instanceof Error) {
    return issued instanceof GridError ? issued : new GridNotReadyError("No card yet")
  }
  const status = await deps.getCardStatus(issued.cardId)
  if (status instanceof Error) return new GridUnavailableError("The card is not readable")
  if (status === "FROZEN") return new CardFrozenError("The card is frozen")
  if (status !== "ACTIVE") return new GridNotReadyError("The card is not active")
  const dollarAccountId = await issued.dollarAccountId()
  if (dollarAccountId instanceof Error) return unavailable(dollarAccountId)

  const cash = await cashRule(deps, accountId, amountCents)
  if (cash instanceof Error) return cash

  // 3 to 8, under the account's card lock, held to the end. The result is kept outside the
  // lock: a lock error after the work ran (the release found the lock expired) must not
  // hide what the work did.
  let ran: Locked | undefined
  const locked = await deps.lock<Locked>(accountId, async (signal) => {
    try {
      ran = {
        value: await underLock({
          deps: { ...deps, signal },
          account,
          amountCents,
          clientKey,
          issued,
          dollarAccountId,
        }),
      }
    } catch (err) {
      cardLoadLogger().error(
        { accountId, errorName: err instanceof Error ? err.name : "unknown" },
        "card load stopped by an error",
      )
      ran = { value: new GridUnavailableError("The load stopped") }
    }
    return ran
  })
  if (ran !== undefined) {
    if (locked instanceof Error) {
      cardLoadLogger().warn(
        { accountId, errorName: locked.name },
        "card load lock error after the work ran",
      )
    }
    return ran.value
  }
  if (locked instanceof Error) return new CardLoadBusyError("Another load is running")
  return locked.value
}

const underLock = async ({
  deps,
  account,
  amountCents,
  clientKey,
  issued,
  dollarAccountId,
}: {
  deps: LoadDeps
  account: Account
  amountCents: number
  clientKey: string
  issued: IssuedCardRef
  dollarAccountId: string
}): Promise<LoadResult | Error> => {
  const accountId = account.id
  const now = deps.now()

  // A request that waited for the lock may find its own key recorded by now.
  const known = await deps.store.findByClientKey(accountId, clientKey)
  if (!(known instanceof Error)) return withState(deps, account, known)
  if (!(known instanceof CouldNotFindError)) {
    return new GridUnavailableError("Loads not readable")
  }

  // Re-checked inside the lock: the amount rules, today's total and the Cash balance.
  const amount = amountRules(amountCents)
  if (amount instanceof Error) return amount
  const daily = await dailyRule(deps, accountId, amountCents, now)
  if (daily instanceof Error) return daily
  const cash = await cashRule(deps, accountId, amountCents)
  if (cash instanceof Error) return cash

  const rail = deps.rail()
  if (rail === undefined) return new CardLoadOffError("No rail")

  const loadId = deps.newLoadId()
  const inserted = await deps.store.insert({
    loadId,
    accountId,
    clientKey,
    amountCents,
    currency: cash.currency,
    route: cash.route,
    userWalletId: cash.userWalletId,
    flashWalletId: cash.flashWalletId,
    cardId: issued.cardId,
    dollarAccountId,
    rail: rail.name,
    state: "PENDING_DEBIT",
    open: true,
    version: 0,
    leaseUntil: new Date(now.getTime() + REQUEST_LEASE_MS),
    credit: { key: creditKeyOf(loadId), attempts: 0 },
    createdAt: now,
    updatedAt: now,
  })
  if (inserted instanceof Error) {
    const index = (inserted as { index?: string }).index
    if (index === "clientKey") {
      const same = await deps.store.findByClientKey(accountId, clientKey)
      if (!(same instanceof Error)) return withState(deps, account, same)
      return new GridUnavailableError("Loads not readable")
    }
    if (index === "open") return new CardLoadBusyError("Another load is open")
    return new GridUnavailableError("The load could not be recorded")
  }
  cardLoadLogger().info(
    {
      loadId,
      accountId,
      amountCents,
      route: cash.route,
      to: "PENDING_DEBIT",
      rail: rail.name,
    },
    "card load",
  )

  const load = await driveCardLoad(deps, inserted, "request")
  return withState(deps, account, load)
}
