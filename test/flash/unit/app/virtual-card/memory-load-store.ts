import { CardLoad, CardLoadStore } from "@app/virtual-card/load/advance"
import { LoadDeps } from "@app/virtual-card/load/load"
import { CouldNotFindError, DuplicateKeyForPersistError } from "@domain/errors"
import { ResourceAttemptsLockServiceError, UnknownLockServiceError } from "@domain/lock"
import { OpsEvent } from "@services/alerts/ops-events"
import { GridApiError, GridTimeoutError } from "@services/grid/errors"
import { CardFundingRail } from "@services/grid/funding-rail"
import { createSandboxRail } from "@services/grid/sandbox-rail"
import {
  CardLoadConflictError,
  CardLoadLateOutcomeError,
  CardLoadTransition,
} from "@services/mongoose/grid-card-loads"
import { GridCardLoadState } from "@services/mongoose/schema"

import { createFakeIbex, FakeIbex } from "./fake-ibex"

// An in-memory card load store with the rules of the `grid-card-loads` collection: a
// unique loadId, a unique {accountId, clientKey}, at most one open load per account,
// compare-and-set on {loadId, state, version}, the forced review by loadId alone, and the
// lease. It also answers the read functions S05 uses.

const OPEN: ReadonlySet<GridCardLoadState> = new Set([
  "PENDING_DEBIT",
  "DEBITED",
  "CREDITING",
  "REFUNDING",
  "NEEDS_REVIEW",
])

const copy = (row: CardLoad): CardLoad => structuredClone(row)

const duplicate = (index: "clientKey" | "open" | "loadId") =>
  Object.assign(new DuplicateKeyForPersistError("duplicate card load key"), { index })

const applySet = (row: CardLoad, set: Record<string, unknown>): void => {
  for (const [path, value] of Object.entries(set)) {
    if (path === "version" || path === "open") continue
    const parts = path.split(".")
    let target = row as unknown as Record<string, unknown>
    for (const part of parts.slice(0, -1)) {
      if (typeof target[part] !== "object" || target[part] === null) target[part] = {}
      target = target[part] as Record<string, unknown>
    }
    target[parts[parts.length - 1]] = structuredClone(value)
  }
}

const leaseFree = (row: CardLoad, now: Date) =>
  row.leaseUntil === undefined ||
  row.leaseUntil === null ||
  new Date(row.leaseUntil).getTime() < now.getTime()

export type WriteFault = "conflict" | "error"

export type MemoryLoadStore = CardLoadStore & {
  rows: () => CardLoad[]
  get: (loadId: string) => CardLoad | undefined
  // The next transition that matches `when` fails with a conflict (or an error) without
  // writing; `when` defaults to any transition.
  failTransition: (when?: (t: CardLoadTransition) => boolean, fault?: WriteFault) => void
  failNextForceReview: () => void
  // Moves the row behind the caller's back, as another writer would.
  tamper: (loadId: string, set: Record<string, unknown>) => void
  findOpen: (accountId: string) => Promise<CardLoad | Error>
  findLatest: (args: { accountId: string; since: Date }) => Promise<CardLoad | Error>
  list: (args: { accountId: string; limit: number }) => Promise<CardLoad[] | Error>
}

export const createMemoryLoadStore = (now: () => Date): MemoryLoadStore => {
  const rows: CardLoad[] = []
  const faults: { when: (t: CardLoadTransition) => boolean; fault: WriteFault }[] = []
  let failForce = false

  const byId = (loadId: string) => rows.find((row) => row.loadId === loadId)

  const otherOpen = (row: CardLoad) =>
    rows.some((other) => other !== row && other.accountId === row.accountId && other.open)

  const write = (row: CardLoad, set: Record<string, unknown>): CardLoad | Error => {
    const next = copy(row)
    applySet(next, set)
    next.open = OPEN.has(next.state)
    next.version = row.version + 1
    next.updatedAt = now()
    if (next.open && otherOpen(row)) return duplicate("open")
    Object.assign(row, next)
    return copy(row)
  }

  return {
    async insert(record) {
      if (byId(record.loadId)) return duplicate("loadId")
      if (
        rows.some(
          (row) =>
            row.accountId === record.accountId && row.clientKey === record.clientKey,
        )
      ) {
        return duplicate("clientKey")
      }
      if (
        record.open &&
        rows.some((row) => row.accountId === record.accountId && row.open)
      ) {
        return duplicate("open")
      }
      const row = copy({
        ...record,
        version: 0,
        createdAt: record.createdAt ?? now(),
        updatedAt: now(),
      })
      rows.push(row)
      return copy(row)
    },
    async findById(loadId) {
      const row = byId(loadId)
      return row ? copy(row) : new CouldNotFindError("Card load not found")
    },
    async findByClientKey(accountId, clientKey) {
      const row = rows.find((r) => r.accountId === accountId && r.clientKey === clientKey)
      return row ? copy(row) : new CouldNotFindError("Card load not found")
    },
    async transition(t) {
      const faultIndex = faults.findIndex((f) => f.when(t))
      if (faultIndex >= 0) {
        const [{ fault }] = faults.splice(faultIndex, 1)
        return fault === "conflict"
          ? new CardLoadConflictError("Card load version or state moved")
          : new Error("write failed")
      }
      if (!t.set.state) return new CardLoadConflictError("No next state")
      const row = byId(t.loadId)
      if (!row || row.state !== t.fromState || row.version !== t.version) {
        return new CardLoadConflictError("Card load version or state moved")
      }
      return write(row, t.set)
    },
    async forceReview({ loadId, set, reviewFrom, version, reason, late }) {
      if (failForce) {
        failForce = false
        return new Error("forced write failed")
      }
      const row = byId(loadId)
      if (!row) return new CouldNotFindError("Card load not found")
      // Only while the load is still in the state the caller saw.
      if (row.state !== reviewFrom || row.version !== version) {
        row.lateOutcomes = [
          ...(row.lateOutcomes ?? []),
          { ...late, fromState: reviewFrom },
        ]
        return new CardLoadLateOutcomeError("Card load moved on; outcome kept beside it")
      }
      return write(row, {
        ...set,
        state: "NEEDS_REVIEW",
        reviewFrom,
        reviewReason: reason,
      })
    },
    async takeLease({ loadId, version, until, now: at }) {
      const row = byId(loadId)
      if (!row || row.version !== version || !leaseFree(row, at)) {
        return new CardLoadConflictError("Card load lease is held")
      }
      // A lease is not a touch: updatedAt stays.
      row.leaseUntil = until
      return copy(row)
    },
    async listDue({ olderThan, now: at, limit }) {
      return rows
        .filter(
          (row) =>
            row.open &&
            row.state !== "NEEDS_REVIEW" &&
            new Date(row.updatedAt).getTime() < olderThan.getTime() &&
            leaseFree(row, at),
        )
        .sort((a, b) => new Date(a.updatedAt).getTime() - new Date(b.updatedAt).getTime())
        .slice(0, limit)
        .map(copy)
    },
    async sumSince({ accountId, since }) {
      return rows
        .filter(
          (row) =>
            row.accountId === accountId &&
            new Date(row.createdAt).getTime() >= since.getTime() &&
            row.state !== "FAILED" &&
            row.state !== "REFUNDED",
        )
        .reduce((total, row) => total + row.amountCents, 0)
    },
    async findOpen(accountId) {
      const row = rows.find((r) => r.accountId === accountId && r.open)
      return row ? copy(row) : new CouldNotFindError("Open card load not found")
    },
    async findLatest({ accountId, since }) {
      const row = rows
        .filter(
          (r) =>
            r.accountId === accountId &&
            new Date(r.createdAt).getTime() >= since.getTime(),
        )
        .sort(
          (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
        )[0]
      return row ? copy(row) : new CouldNotFindError("Card load not found")
    },
    async list({ accountId, limit }) {
      return rows
        .filter((r) => r.accountId === accountId && r.state !== "FAILED")
        .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
        .slice(0, limit)
        .map(copy)
    },
    rows: () => rows.map(copy),
    get: (loadId) => {
      const row = byId(loadId)
      return row ? copy(row) : undefined
    },
    failTransition: (when = () => true, fault = "conflict") => {
      faults.push({ when, fault })
    },
    failNextForceReview: () => {
      failForce = true
    },
    tamper: (loadId, set) => {
      const row = byId(loadId)
      if (row) applySet(row, set)
    },
  }
}

// A lock that refuses at once while held, as redlock does once its retries run out.
// `exclusive: false` always runs `fn`, so two actors meet with only compare-and-set
// between them. `abortAll` turns every held signal aborted, as a failed extension does.
// `errorAfterNext` runs `fn`, then answers a lock error, as a release on an expired lock does.
export const createMemoryLock = ({ exclusive = true }: { exclusive?: boolean } = {}) => {
  const held = new Set<string>()
  const signals = new Set<{ aborted: boolean }>()
  let failNext = false
  let errorAfter = false
  const lock: LoadDeps["lock"] = async (accountId, fn) => {
    if (failNext) {
      failNext = false
      return new ResourceAttemptsLockServiceError()
    }
    if (exclusive && held.has(accountId)) return new ResourceAttemptsLockServiceError()
    held.add(accountId)
    const signal = { aborted: false }
    signals.add(signal)
    try {
      const result = await fn(signal)
      if (errorAfter) {
        errorAfter = false
        return new UnknownLockServiceError("release failed")
      }
      return result
    } finally {
      held.delete(accountId)
      signals.delete(signal)
    }
  }
  return {
    lock,
    held,
    failNext: () => {
      failNext = true
    },
    errorAfterNext: () => {
      errorAfter = true
    },
    abortAll: () => {
      for (const signal of signals) signal.aborted = true
    },
  }
}

export type FundAnswer =
  | "ok"
  | "rejected"
  | "unauthorized"
  | "forbidden"
  | "timeout"
  | "server"

// The sandbox rail over a recording fund call. Credited cents are kept per account.
export const createTestRail = ({ failAmountCents = 0 } = {}) => {
  const funds: { key: string; accountId: string; amountCents: number }[] = []
  const credited = new Map<string, number>()
  const answers: FundAnswer[] = []
  const tools = {
    fundInternalAccount: async (
      accountId: string,
      amountCents: number,
      key: string,
    ): Promise<never> => {
      funds.push({ key, accountId, amountCents })
      const answer = answers.shift() ?? "ok"
      if (answer === "rejected") {
        return new GridApiError({
          status: 400,
          code: "INVALID_INPUT",
          reason: "",
        }) as never
      }
      if (answer === "unauthorized") {
        return new GridApiError({
          status: 401,
          code: "UNAUTHORIZED",
          reason: "",
        }) as never
      }
      if (answer === "forbidden") {
        return new GridApiError({ status: 403, code: "FORBIDDEN", reason: "" }) as never
      }
      if (answer === "server") {
        return new GridApiError({ status: 500, code: "INTERNAL", reason: "" }) as never
      }
      credited.set(accountId, (credited.get(accountId) ?? 0) + amountCents)
      if (answer === "timeout") return new GridTimeoutError("timed out") as never
      return { id: accountId } as never
    },
  }
  const rail: CardFundingRail = createSandboxRail({ tools, failAmountCents })
  return {
    rail,
    funds,
    credited: (accountId: string) => credited.get(accountId) ?? 0,
    next: (answer: FundAnswer) => {
      answers.push(answer)
    },
  }
}

export const USER_ACCOUNT = "acct-user"
export const DOLLAR_ACCOUNT = "InternalAccount:usd-1"
export const START = new Date("2026-12-11T12:00:00.000Z")

export type LoadHarness = {
  deps: LoadDeps
  ibex: FakeIbex
  store: MemoryLoadStore
  lock: ReturnType<typeof createMemoryLock>
  rail: ReturnType<typeof createTestRail>
  events: OpsEvent[]
  clock: { now: Date; advance: (ms: number) => void; set: (date: Date) => void }
  card: { status: string; issued: boolean }
  account: Account
}

// Everything a load spec needs, in memory: the fake IBEX with a user and a Flash wallet on
// the usdt route, the store, the lock, the rail and an ops event list.
export const createLoadHarness = ({
  cashCents = 2000,
  failAmountCents = 0,
}: { cashCents?: number; failAmountCents?: number } = {}): LoadHarness => {
  const clock = {
    now: new Date(START),
    advance: (ms: number) => {
      clock.now = new Date(clock.now.getTime() + ms)
    },
    set: (date: Date) => {
      clock.now = new Date(date)
    },
  }
  const ibex = createFakeIbex()
  ibex.addWallet({ id: "w-user-usd", accountId: USER_ACCOUNT, currency: "USD", cents: 0 })
  ibex.addWallet({
    id: "w-user-usdt",
    accountId: USER_ACCOUNT,
    currency: "USDT",
    cents: cashCents,
  })
  ibex.addWallet({
    id: "w-flash-usd",
    accountId: "acct-flash",
    currency: "USD",
    cents: 0,
  })
  ibex.addWallet({
    id: "w-flash-usdt",
    accountId: "acct-flash",
    currency: "USDT",
    cents: 100000,
  })
  ibex.setBankOwner("w-flash-usd")
  const store = createMemoryLoadStore(() => clock.now)
  const lock = createMemoryLock()
  const rail = createTestRail({ failAmountCents })
  const events: OpsEvent[] = []
  const card = { status: "ACTIVE", issued: true }
  let ids = 0
  const deps: LoadDeps = {
    store,
    cash: ibex,
    rail: () => rail.rail,
    notify: (event) => {
      events.push(event)
    },
    now: () => clock.now,
    lock: lock.lock,
    findIssuedCard: async () =>
      card.issued
        ? { cardId: "card-1", dollarAccountId: async () => DOLLAR_ACCOUNT }
        : new CouldNotFindError("No card"),
    getCardStatus: async () => card.status,
    newLoadId: () => {
      ids += 1
      return `load${String(ids).padStart(20, "0")}`
    },
  }
  const account = {
    id: USER_ACCOUNT,
    status: "active",
    level: 2,
  } as unknown as Account
  return { deps, ibex, store, lock, rail, events, clock, card, account }
}

// The Grid config the load specs run with; a spec's `@config` mock returns it.
export const testGridConfig = () => ({
  enabled: true,
  minAccountLevel: 1,
  load: {
    enabled: true,
    rail: "sandbox",
    allowedAccountIds: [USER_ACCOUNT],
    minCents: 100,
    maxCents: 500,
    dailyCents: 1000,
    dayStartUtcHour: 5,
    sandboxFailAmountCents: 0,
    reconcileIntervalMs: 30000,
    reviewAfterMs: 600000,
  },
})

export const REVIEW_AFTER_MS = 600000

// A promise a fake can wait on, and the hook that tells the test it has arrived.
export const pausePoint = () => {
  let release: () => void = () => undefined
  let arrive: () => void = () => undefined
  const released = new Promise<void>((resolve) => {
    release = resolve
  })
  const arrived = new Promise<void>((resolve) => {
    arrive = resolve
  })
  return { released, arrived, release: () => release(), arrive: () => arrive() }
}
