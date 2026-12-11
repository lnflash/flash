import { GridCard as GridCardModel, IGridCardRecord, ensureGridIndexes } from "./schema"

export type GridCardUpdate = {
  status: string
  last4: string
  expMonth: number
  expYear: number
  updatedAt: string | Date
}

export type GridCardSnapshot = GridCardUpdate & { id: string }

export class DuplicateKeyError extends Error {
  constructor(message = "duplicate key") {
    super(message)
    this.name = "DuplicateKeyError"
  }
}

export type IssueStore = {
  findLive(accountId: string): Promise<IGridCardRecord | undefined | Error>
  countClosed(accountId: string): Promise<number | Error>
  insertPending(
    accountId: string,
    issueKey: string,
  ): Promise<IGridCardRecord | DuplicateKeyError | Error>
}

export const isLive = (status: string): boolean => status !== "CLOSED"

export const isNewer = (
  incoming: Date | string | number,
  stored?: Date | string | number | null,
): boolean => {
  if (stored === undefined || stored === null) return true
  return new Date(incoming).getTime() > new Date(stored).getTime()
}

export const issueKeyFor = (accountId: string, n: number): string =>
  `flash-card-${accountId}-${n}`

const toError = (error: unknown): Error =>
  error instanceof Error ? error : new Error(String(error))

const isDuplicateKey = (error: unknown): boolean =>
  typeof error === "object" &&
  error !== null &&
  (error as { code?: unknown }).code === 11000

const attachedCardId = (row: IGridCardRecord): string | undefined => {
  if (row.cardId === null || row.cardId === undefined || row.cardId === "") {
    return undefined
  }
  return row.cardId
}

export const findLive = async (
  accountId: string,
): Promise<IGridCardRecord | undefined | Error> => {
  try {
    const row = await GridCardModel.findOne({ accountId: { $eq: accountId }, live: true })
    return row ?? undefined
  } catch (error) {
    return toError(error)
  }
}

export const countClosed = async (accountId: string): Promise<number | Error> => {
  try {
    return await GridCardModel.countDocuments({
      accountId: { $eq: accountId },
      live: false,
    })
  } catch (error) {
    return toError(error)
  }
}

export const insertPending = async (
  accountId: string,
  issueKey: string,
): Promise<IGridCardRecord | DuplicateKeyError | Error> => {
  try {
    await ensureGridIndexes()
    return await GridCardModel.create({
      accountId,
      issueKey,
      status: "PENDING",
      live: true,
    })
  } catch (error) {
    if (isDuplicateKey(error)) return new DuplicateKeyError()
    return toError(error)
  }
}

export const mongoIssueStore: IssueStore = {
  findLive,
  countClosed,
  insertPending,
}

export const findLiveCardByAccountId = async (
  accountId: string,
): Promise<IGridCardRecord | undefined | Error> => findLive(accountId)

export const applyCardUpdate = async (
  cardId: string,
  card: GridCardUpdate,
): Promise<boolean | Error> => {
  try {
    await ensureGridIndexes()
    const updatedAt = new Date(card.updatedAt)
    const row = await GridCardModel.findOneAndUpdate(
      {
        cardId: { $eq: cardId },
        $or: [
          { gridUpdatedAt: { $exists: false } },
          { gridUpdatedAt: null },
          { gridUpdatedAt: { $lt: updatedAt } },
        ],
      },
      {
        $set: {
          status: card.status,
          live: isLive(card.status),
          last4: card.last4,
          expMonth: card.expMonth,
          expYear: card.expYear,
          gridUpdatedAt: updatedAt,
        },
      },
      { new: true },
    )
    return row !== null
  } catch (error) {
    return toError(error)
  }
}

export const attachCardId = async (
  issueKey: string,
  card: GridCardSnapshot,
): Promise<IGridCardRecord | Error> => {
  try {
    await ensureGridIndexes()
    const existing = await GridCardModel.findOne({ issueKey: { $eq: issueKey } })
    if (!existing) return new Error("Card row not found")

    const existingCardId = attachedCardId(existing)
    if (existingCardId && existingCardId !== card.id) {
      return new Error("Card row is attached to another card")
    }

    const updatedAt = new Date(card.updatedAt)
    const row = await GridCardModel.findOneAndUpdate(
      {
        issueKey: { $eq: issueKey },
        $or: [
          { cardId: { $exists: false } },
          { cardId: null },
          { cardId: { $eq: card.id } },
        ],
        $and: [
          {
            $or: [
              { gridUpdatedAt: { $exists: false } },
              { gridUpdatedAt: null },
              { gridUpdatedAt: { $lt: updatedAt } },
            ],
          },
        ],
      },
      {
        $set: {
          cardId: card.id,
          status: card.status,
          live: isLive(card.status),
          last4: card.last4,
          expMonth: card.expMonth,
          expYear: card.expYear,
          gridUpdatedAt: updatedAt,
        },
      },
      { new: true },
    )
    if (row) return row

    // Nothing was written: the row already carries this card at the same or a
    // newer timestamp, or another caller attached a different card after our read.
    const current = await GridCardModel.findOne({ issueKey: { $eq: issueKey } })
    if (!current) return new Error("Card row not found")
    const currentCardId = attachedCardId(current)
    if (currentCardId && currentCardId !== card.id) {
      return new Error("Card row is attached to another card")
    }
    return current
  } catch (error) {
    return toError(error)
  }
}
