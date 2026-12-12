jest.mock("@services/ibex/client")
jest.mock("@services/grid")

import { DuplicateKeyForPersistError } from "@domain/errors"
import {
  CardLoadConflictError,
  CardLoadLateOutcomeError,
  forceCardLoadReview,
  insertCardLoad,
  sumCardLoadsSince,
  takeCardLoadLease,
  transitionCardLoad,
} from "@services/mongoose/grid-card-loads"
import {
  GridCardLoad as GridCardLoadModel,
  IGridCardLoadRecord,
} from "@services/mongoose/schema"

const accountIds: string[] = []
let seq = 0

const nextSuffix = () => `${Date.now()}-${seq++}`

const newAccountId = () => {
  const accountId = `acct-load-${nextSuffix()}`
  accountIds.push(accountId)
  return accountId
}

const cardLoad = (
  accountId: string,
  clientKey: string,
  overrides: Partial<IGridCardLoadRecord> = {},
): IGridCardLoadRecord => ({
  loadId: `load-${clientKey}-${nextSuffix()}`,
  accountId,
  clientKey,
  amountCents: 100,
  currency: "USD",
  route: "usdt",
  userWalletId: `wallet-${accountId}`,
  state: "PENDING_DEBIT",
  open: true,
  version: 0,
  createdAt: new Date(),
  updatedAt: new Date(),
  ...overrides,
})

const insert = async (record: IGridCardLoadRecord): Promise<IGridCardLoadRecord> => {
  const result = await insertCardLoad(record)
  if (result instanceof Error) throw result
  return result
}

const duplicateIndex = (result: unknown): string | undefined =>
  (result as { index?: string }).index

describe("grid card load store", () => {
  afterAll(async () => {
    await GridCardLoadModel.deleteMany({ accountId: { $in: accountIds } })
  })

  it("refuses a repeated client key", async () => {
    const accountId = newAccountId()
    await insert(cardLoad(accountId, "key-1"))

    const duplicate = await insertCardLoad(cardLoad(accountId, "key-1"))
    expect(duplicate).toBeInstanceOf(DuplicateKeyForPersistError)
    expect(duplicateIndex(duplicate)).toBe("clientKey")
  })

  it("refuses a second open load for the same account", async () => {
    const accountId = newAccountId()
    await insert(cardLoad(accountId, "key-1"))

    const duplicate = await insertCardLoad(cardLoad(accountId, "key-2"))
    expect(duplicate).toBeInstanceOf(DuplicateKeyForPersistError)
    expect(duplicateIndex(duplicate)).toBe("open")
  })

  it("allows a second load once the first is CREDITED", async () => {
    const accountId = newAccountId()
    const first = await insert(cardLoad(accountId, "key-1"))

    const credited = await transitionCardLoad({
      loadId: first.loadId,
      fromState: "PENDING_DEBIT",
      version: first.version,
      set: { state: "CREDITED" },
    })
    expect(credited).not.toBeInstanceOf(Error)
    if (credited instanceof Error) throw credited
    expect(credited.open).toBe(false)

    const second = await insertCardLoad(cardLoad(accountId, "key-2"))
    expect(second).not.toBeInstanceOf(Error)
  })

  it("refuses a stale version", async () => {
    const accountId = newAccountId()
    const first = await insert(cardLoad(accountId, "key-1"))

    const debited = await transitionCardLoad({
      loadId: first.loadId,
      fromState: "PENDING_DEBIT",
      version: first.version,
      set: { state: "DEBITED" },
    })
    expect(debited).not.toBeInstanceOf(Error)
    if (debited instanceof Error) throw debited

    const stale = await transitionCardLoad({
      loadId: first.loadId,
      fromState: "DEBITED",
      version: first.version,
      set: { state: "CREDITING" },
    })
    expect(stale).toBeInstanceOf(CardLoadConflictError)
  })

  it("forces a review after a lost compare-and-set", async () => {
    const accountId = newAccountId()
    const first = await insert(cardLoad(accountId, "key-1"))

    const reviewed = await forceCardLoadReview({
      loadId: first.loadId,
      set: { failureCode: "debit_timeout" },
      reviewFrom: "PENDING_DEBIT",
      version: first.version,
      reason: "lost_compare_and_set",
      late: { step: "debit", outcome: "succeeded", at: new Date() },
    })
    expect(reviewed).not.toBeInstanceOf(Error)
    if (reviewed instanceof Error) throw reviewed
    expect(reviewed.state).toBe("NEEDS_REVIEW")
    expect(reviewed.open).toBe(true)
    expect(reviewed.version).toBe(first.version + 1)
    expect(reviewed.reviewFrom).toBe("PENDING_DEBIT")
    expect(reviewed.reviewReason).toBe("lost_compare_and_set")
    expect(reviewed.failureCode).toBe("debit_timeout")
  })

  it("keeps a late outcome beside a load that moved on, and leaves its state", async () => {
    const accountId = newAccountId()
    const first = await insert(cardLoad(accountId, "key-1"))
    const late = await forceCardLoadReview({
      loadId: first.loadId,
      set: { "debit.payOutcome": "succeeded" },
      reviewFrom: "CREDITING",
      version: first.version,
      reason: "lost-write",
      late: { step: "credit", outcome: "credited", at: new Date() },
    })
    expect(late).toBeInstanceOf(CardLoadLateOutcomeError)
    const row = await GridCardLoadModel.findOne({ loadId: first.loadId })
    expect(row?.state).toBe(first.state)
    expect(row?.version).toBe(first.version)
    expect(row?.lateOutcomes?.map((o) => [o.step, o.outcome, o.fromState])).toEqual([
      ["credit", "credited", "CREDITING"],
    ])
  })

  it("takes a lease only while none is held", async () => {
    const accountId = newAccountId()
    const first = await insert(cardLoad(accountId, "key-1"))
    const now = new Date()
    const until = new Date(now.getTime() + 60000)

    const leased = await takeCardLoadLease({
      loadId: first.loadId,
      version: first.version,
      until,
      now,
    })
    expect(leased).not.toBeInstanceOf(Error)
    if (leased instanceof Error) throw leased
    expect(leased.leaseUntil?.getTime()).toBe(until.getTime())

    const refused = await takeCardLoadLease({
      loadId: first.loadId,
      version: first.version,
      until: new Date(now.getTime() + 120000),
      now,
    })
    expect(refused).toBeInstanceOf(CardLoadConflictError)

    const later = new Date(until.getTime() + 1000)
    const reLeased = await takeCardLoadLease({
      loadId: first.loadId,
      version: first.version,
      until: new Date(later.getTime() + 60000),
      now: later,
    })
    expect(reLeased).not.toBeInstanceOf(Error)
  })

  it("the daily sum skips FAILED and REFUNDED", async () => {
    const accountId = newAccountId()
    const since = new Date(Date.now() - 60000)

    const failed = await insert(cardLoad(accountId, "key-1", { amountCents: 100 }))
    const failedResult = await transitionCardLoad({
      loadId: failed.loadId,
      fromState: "PENDING_DEBIT",
      version: failed.version,
      set: { state: "FAILED" },
    })
    expect(failedResult).not.toBeInstanceOf(Error)

    const credited = await insert(cardLoad(accountId, "key-2", { amountCents: 200 }))
    const creditedResult = await transitionCardLoad({
      loadId: credited.loadId,
      fromState: "PENDING_DEBIT",
      version: credited.version,
      set: { state: "CREDITED" },
    })
    expect(creditedResult).not.toBeInstanceOf(Error)

    const refunded = await insert(cardLoad(accountId, "key-3", { amountCents: 300 }))
    const refunding = await transitionCardLoad({
      loadId: refunded.loadId,
      fromState: "PENDING_DEBIT",
      version: refunded.version,
      set: { state: "REFUNDING" },
    })
    expect(refunding).not.toBeInstanceOf(Error)
    if (refunding instanceof Error) throw refunding
    const refundedResult = await transitionCardLoad({
      loadId: refunded.loadId,
      fromState: "REFUNDING",
      version: refunding.version,
      set: { state: "REFUNDED" },
    })
    expect(refundedResult).not.toBeInstanceOf(Error)

    expect(await sumCardLoadsSince({ accountId, since })).toBe(200)
  })
})
