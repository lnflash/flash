import {
  CouldNotFindError,
  DuplicateKeyForPersistError,
  RepositoryError,
} from "@domain/errors"

import {
  GridCardLoad as GridCardLoadModel,
  GridCardLoadState,
  IGridCardLoadLateOutcomeRecord,
  IGridCardLoadRecord,
  ensureGridIndexes,
} from "./schema"
import { parseRepositoryError } from "./utils"

export class CardLoadConflictError extends RepositoryError {}
// The forced review found the load in another state than the caller saw: the outcome was
// kept in `lateOutcomes` and the state left as it is.
export class CardLoadLateOutcomeError extends RepositoryError {}

type CardLoadDuplicateIndex = "clientKey" | "open"

type CardLoadDuplicateKeyError = DuplicateKeyForPersistError & {
  index: CardLoadDuplicateIndex
}

const OPEN_STATES: ReadonlySet<GridCardLoadState> = new Set([
  "PENDING_DEBIT",
  "DEBITED",
  "CREDITING",
  "REFUNDING",
  "NEEDS_REVIEW",
])

const isOpenState = (state: GridCardLoadState): boolean => OPEN_STATES.has(state)

const isDuplicateKey = (error: unknown): boolean =>
  typeof error === "object" &&
  error !== null &&
  (error as { code?: unknown }).code === 11000

const duplicateIndexFor = (error: unknown): CardLoadDuplicateIndex => {
  const message = (error as { message?: unknown }).message
  if (typeof message === "string") {
    if (message.includes("accountId_open_unique")) return "open"
    if (message.includes("accountId_clientKey_unique")) return "clientKey"
  }
  const keyPattern = (error as { keyPattern?: Record<string, unknown> }).keyPattern
  if (keyPattern && "open" in keyPattern) return "open"
  return "clientKey"
}

const duplicateKeyError = (index: CardLoadDuplicateIndex): CardLoadDuplicateKeyError =>
  Object.assign(new DuplicateKeyForPersistError("duplicate card load key"), { index })

const toRepositoryError = (error: unknown): RepositoryError =>
  error instanceof RepositoryError ? error : parseRepositoryError(error)

const withoutManagedFields = (set: Record<string, unknown>): Record<string, unknown> => {
  const fields = { ...set }
  delete fields.version
  delete fields.open
  return fields
}

export type CardLoadTransition = {
  loadId: string
  fromState: GridCardLoadState
  version: number
  set: Record<string, unknown>
}

export type CardLoadLease = {
  loadId: string
  version: number
  until: Date
  now: Date
}

export type CardLoadReview = {
  loadId: string
  set: Record<string, unknown>
  // The state the caller saw before its money call. The forced write matches only it.
  reviewFrom: GridCardLoadState
  // The version the caller saw: the forced write matches only that exact record.
  version: number
  reason: string
  late: Omit<IGridCardLoadLateOutcomeRecord, "fromState">
}

export const insertCardLoad = async (
  record: IGridCardLoadRecord,
): Promise<IGridCardLoadRecord | RepositoryError> => {
  try {
    await ensureGridIndexes()
    return await GridCardLoadModel.create(record)
  } catch (error) {
    if (isDuplicateKey(error)) return duplicateKeyError(duplicateIndexFor(error))
    return toRepositoryError(error)
  }
}

export const findCardLoadById = async (
  loadId: string,
): Promise<IGridCardLoadRecord | RepositoryError> => {
  try {
    await ensureGridIndexes()
    const row = await GridCardLoadModel.findOne({ loadId: { $eq: loadId } })
    if (!row) return new CouldNotFindError("Card load not found")
    return row
  } catch (error) {
    return toRepositoryError(error)
  }
}

export const findCardLoadByClientKey = async (
  accountId: string,
  clientKey: string,
): Promise<IGridCardLoadRecord | RepositoryError> => {
  try {
    await ensureGridIndexes()
    const row = await GridCardLoadModel.findOne({
      accountId: { $eq: accountId },
      clientKey: { $eq: clientKey },
    })
    if (!row) return new CouldNotFindError("Card load not found")
    return row
  } catch (error) {
    return toRepositoryError(error)
  }
}

export const transitionCardLoad = async ({
  loadId,
  fromState,
  version,
  set,
}: CardLoadTransition): Promise<IGridCardLoadRecord | RepositoryError> => {
  try {
    await ensureGridIndexes()
    const nextState = set.state as GridCardLoadState | undefined
    if (!nextState) return new CardLoadConflictError("No next state")

    const row = await GridCardLoadModel.findOneAndUpdate(
      { loadId: { $eq: loadId }, state: fromState, version },
      {
        $set: {
          ...withoutManagedFields(set),
          state: nextState,
          open: isOpenState(nextState),
        },
        $inc: { version: 1 },
      },
      { new: true },
    )
    if (!row) return new CardLoadConflictError("Card load version or state moved")
    return row
  } catch (error) {
    return toRepositoryError(error)
  }
}

// After a money call whose compare-and-set lost. It moves the load to NEEDS_REVIEW only
// while the load is still in the state the caller saw; when another actor has moved it on,
// the outcome is pushed onto `lateOutcomes` and the state is left alone
// (CardLoadLateOutcomeError).
export const forceCardLoadReview = async ({
  loadId,
  set,
  reviewFrom,
  version,
  reason,
  late,
}: CardLoadReview): Promise<IGridCardLoadRecord | RepositoryError> => {
  try {
    await ensureGridIndexes()
    const row = await GridCardLoadModel.findOneAndUpdate(
      { loadId: { $eq: loadId }, state: reviewFrom, version },
      {
        $set: {
          ...withoutManagedFields(set),
          state: "NEEDS_REVIEW",
          open: true,
          reviewFrom,
          reviewReason: reason,
        },
        $inc: { version: 1 },
      },
      { new: true },
    )
    if (row) return row
    const kept = await GridCardLoadModel.findOneAndUpdate(
      { loadId: { $eq: loadId } },
      { $push: { lateOutcomes: { ...late, fromState: reviewFrom } } },
      { new: true, timestamps: false },
    )
    if (!kept) return new CouldNotFindError("Card load not found")
    return new CardLoadLateOutcomeError("Card load moved on; outcome kept beside it")
  } catch (error) {
    return toRepositoryError(error)
  }
}

export const takeCardLoadLease = async ({
  loadId,
  version,
  until,
  now,
}: CardLoadLease): Promise<IGridCardLoadRecord | RepositoryError> => {
  try {
    await ensureGridIndexes()
    const row = await GridCardLoadModel.findOneAndUpdate(
      {
        loadId: { $eq: loadId },
        version,
        $or: [
          { leaseUntil: { $exists: false } },
          { leaseUntil: null },
          { leaseUntil: { $lt: now } },
        ],
      },
      { $set: { leaseUntil: until } },
      // A lease is not a touch: the load stays due on the next round.
      { new: true, timestamps: false },
    )
    if (!row) return new CardLoadConflictError("Card load lease is held")
    return row
  } catch (error) {
    return toRepositoryError(error)
  }
}

export const listDueCardLoads = async ({
  olderThan,
  now,
  limit,
}: {
  olderThan: Date
  now: Date
  limit: number
}): Promise<IGridCardLoadRecord[] | RepositoryError> => {
  try {
    await ensureGridIndexes()
    return await GridCardLoadModel.find({
      open: true,
      state: { $ne: "NEEDS_REVIEW" },
      updatedAt: { $lt: olderThan },
      $or: [
        { leaseUntil: { $exists: false } },
        { leaseUntil: null },
        { leaseUntil: { $lt: now } },
      ],
    })
      .sort({ updatedAt: 1 })
      .limit(limit)
  } catch (error) {
    return toRepositoryError(error)
  }
}

export const sumCardLoadsSince = async ({
  accountId,
  since,
}: {
  accountId: string
  since: Date
}): Promise<number | RepositoryError> => {
  try {
    await ensureGridIndexes()
    const rows = await GridCardLoadModel.aggregate<{ total?: number }>([
      {
        $match: {
          accountId: { $eq: accountId },
          createdAt: { $gte: since },
          state: { $nin: ["FAILED", "REFUNDED"] },
        },
      },
      { $group: { _id: null, total: { $sum: "$amountCents" } } },
    ])
    return rows[0]?.total ?? 0
  } catch (error) {
    return toRepositoryError(error)
  }
}

export const findOpenCardLoad = async (
  accountId: string,
): Promise<IGridCardLoadRecord | RepositoryError> => {
  try {
    await ensureGridIndexes()
    const row = await GridCardLoadModel.findOne({
      accountId: { $eq: accountId },
      open: true,
    })
    if (!row) return new CouldNotFindError("Open card load not found")
    return row
  } catch (error) {
    return toRepositoryError(error)
  }
}

export const findLatestCardLoad = async ({
  accountId,
  since,
}: {
  accountId: string
  since: Date
}): Promise<IGridCardLoadRecord | RepositoryError> => {
  try {
    await ensureGridIndexes()
    const row = await GridCardLoadModel.findOne({
      accountId: { $eq: accountId },
      createdAt: { $gte: since },
    }).sort({ createdAt: -1 })
    if (!row) return new CouldNotFindError("Card load not found")
    return row
  } catch (error) {
    return toRepositoryError(error)
  }
}

export const listCardLoads = async ({
  accountId,
  limit,
}: {
  accountId: string
  limit: number
}): Promise<IGridCardLoadRecord[] | RepositoryError> => {
  try {
    await ensureGridIndexes()
    return await GridCardLoadModel.find({
      accountId: { $eq: accountId },
      state: { $ne: "FAILED" },
    })
      .sort({ createdAt: -1 })
      .limit(limit)
  } catch (error) {
    return toRepositoryError(error)
  }
}

export const findCardLoadsByDebitTransactionIds = async ({
  userWalletId,
  transactionIds,
}: {
  userWalletId: string
  transactionIds: string[]
}): Promise<IGridCardLoadRecord[] | RepositoryError> => {
  try {
    await ensureGridIndexes()
    return await GridCardLoadModel.find({
      "userWalletId": { $eq: userWalletId },
      "debit.transactionId": { $in: transactionIds },
    })
  } catch (error) {
    return toRepositoryError(error)
  }
}
