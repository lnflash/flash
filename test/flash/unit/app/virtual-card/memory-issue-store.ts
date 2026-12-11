import { CouldNotFindError } from "@domain/errors"
import {
  DuplicateKeyError,
  GridCardSnapshot,
  GridCardUpdate,
  IssueStore,
  isLive,
  isNewer,
} from "@services/mongoose/grid-cards"
import { IGridCardholderRecord, IGridCardRecord } from "@services/mongoose/schema"
import { CreateCardholderInput } from "@services/mongoose/grid-cardholders"

export type MemoryIssueStoreOptions = {
  // The first two findLive calls wait for each other, then both see the rows as they were
  // before either went on.
  barrier?: 2
  // The first countClosed answers one less than the truth.
  staleCountOnce?: boolean
  // Every insert is DuplicateKeyError and findLive always sees nothing.
  alwaysDuplicate?: boolean
}

export type IssueStoreCall =
  | { method: "findLive"; accountId: string }
  | { method: "countClosed"; accountId: string }
  | { method: "insertPending"; accountId: string; issueKey: string }

const copy = (row: IGridCardRecord): IGridCardRecord => ({ ...row })

// An in-memory card store that enforces both unique rules of S04's collection: one live row
// per account, and a unique issueKey. It also stands in for the rest of S04's card repository
// (attachCardId, applyCardUpdate, findLiveCardByAccountId) with the same rules.
export const createMemoryIssueStore = (options: MemoryIssueStoreOptions = {}) => {
  const rows: IGridCardRecord[] = []
  const calls: IssueStoreCall[] = []
  let barrierArrivals = 0
  const barrierWaiters: (() => void)[] = []
  let staleCountUsed = false

  const liveRow = (accountId: string) =>
    rows.find((row) => row.accountId === accountId && row.live)

  const store: IssueStore = {
    async findLive(accountId) {
      calls.push({ method: "findLive", accountId })
      const seen = liveRow(accountId)
      const result = seen === undefined ? undefined : copy(seen)
      if (options.barrier === 2 && barrierArrivals < 2) {
        barrierArrivals += 1
        await new Promise<void>((resolve) => {
          barrierWaiters.push(resolve)
          if (barrierWaiters.length === 2) barrierWaiters.forEach((wake) => wake())
        })
      }
      if (options.alwaysDuplicate) return undefined
      return result
    },
    async countClosed(accountId) {
      calls.push({ method: "countClosed", accountId })
      const count = rows.filter((row) => row.accountId === accountId && !row.live).length
      if (options.staleCountOnce && !staleCountUsed) {
        staleCountUsed = true
        return Math.max(count - 1, 0)
      }
      return count
    },
    async insertPending(accountId, issueKey) {
      calls.push({ method: "insertPending", accountId, issueKey })
      if (options.alwaysDuplicate) return new DuplicateKeyError()
      if (rows.some((row) => row.issueKey === issueKey) || liveRow(accountId)) {
        return new DuplicateKeyError()
      }
      const row: IGridCardRecord = {
        accountId,
        issueKey,
        status: "PENDING",
        live: true,
        createdAt: new Date(),
      }
      rows.push(row)
      return copy(row)
    },
  }

  const write = (row: IGridCardRecord, card: GridCardUpdate) => {
    row.status = card.status
    row.live = isLive(card.status)
    row.last4 = card.last4
    row.expMonth = card.expMonth
    row.expYear = card.expYear
    row.gridUpdatedAt = new Date(card.updatedAt)
  }

  const attachCardId = async (
    issueKey: string,
    card: GridCardSnapshot,
  ): Promise<IGridCardRecord | Error> => {
    const row = rows.find((r) => r.issueKey === issueKey)
    if (row === undefined) return new Error("Card row not found")
    if (row.cardId && row.cardId !== card.id) {
      return new Error("Card row is attached to another card")
    }
    if (isNewer(card.updatedAt, row.gridUpdatedAt)) {
      row.cardId = card.id
      write(row, card)
    }
    return copy(row)
  }

  const applyCardUpdate = async (
    cardId: string,
    card: GridCardUpdate,
  ): Promise<boolean | Error> => {
    const row = rows.find((r) => r.cardId === cardId)
    if (row === undefined || !isNewer(card.updatedAt, row.gridUpdatedAt)) return false
    write(row, card)
    return true
  }

  const findLiveCardByAccountId = async (accountId: string) => {
    const row = liveRow(accountId)
    return row === undefined ? undefined : copy(row)
  }

  return { store, rows, calls, attachCardId, applyCardUpdate, findLiveCardByAccountId }
}

export type MemoryIssueStore = ReturnType<typeof createMemoryIssueStore>

// S04's cardholder repository, in memory, with its unique accountId and customerId.
export const createMemoryCardholders = () => {
  const rows: IGridCardholderRecord[] = []
  return {
    rows,
    async createCardholder(data: CreateCardholderInput) {
      if (
        rows.some(
          (r) => r.accountId === data.accountId || r.customerId === data.customerId,
        )
      ) {
        return new Error("duplicate cardholder")
      }
      const row: IGridCardholderRecord = {
        ...data,
        consents: data.consents ?? [],
        createdAt: new Date(),
        updatedAt: new Date(),
      }
      rows.push(row)
      return { ...row }
    },
    async findCardholderByAccountId(accountId: string) {
      const row = rows.find((r) => r.accountId === accountId)
      return row ? { ...row } : new CouldNotFindError("Cardholder not found")
    },
    async findCardholderByCustomerId(customerId: string) {
      const row = rows.find((r) => r.customerId === customerId)
      return row ? { ...row } : new CouldNotFindError("Cardholder not found")
    },
    async updateCardholderKyc(customerId: string, kycStatus: string) {
      const row = rows.find((r) => r.customerId === customerId)
      if (!row) return new CouldNotFindError("Cardholder not found")
      row.kycStatus = kycStatus
      row.updatedAt = new Date()
      return { ...row }
    },
    async setCardholderDollarAccount(customerId: string, internalAccountId: string) {
      const row = rows.find((r) => r.customerId === customerId)
      if (!row) return new CouldNotFindError("Cardholder not found")
      // Like the repository: an id already stored is kept.
      if (!row.internalAccountId) {
        row.internalAccountId = internalAccountId
        row.updatedAt = new Date()
      }
      return { ...row }
    },
  }
}

export type MemoryCardholders = ReturnType<typeof createMemoryCardholders>
