jest.mock("@services/mongoose/ibex-onchain-pending-receives", () => ({
  ...jest.requireActual("@services/mongoose/ibex-onchain-pending-receives"),
  IbexOnChainPendingReceivesRepository: () => ({
    listOpenByWalletIds: (...args: unknown[]) => mockListOpenPending(...args),
  }),
}))

jest.mock("@services/ibex/client", () => ({
  __esModule: true,
  default: { getAccountTransactions: jest.fn() },
}))

const mockListOpenPending = jest.fn()

import { getTransactionsForWallets } from "@app/wallets/get-transactions-for-wallet"
import {
  decodeIbexHistoryCursor,
  encodeIbexHistoryCursor,
} from "@app/wallets/ibex-history-cursor"
import { ibexPageCovering } from "@app/wallets/ibex-history-page"
import { WalletCurrency } from "@domain/shared"
import {
  checkedTransactionsConnectionArgs,
  connectionFromTransactionsPage,
} from "@graphql/connections"
import Ibex from "@services/ibex/client"
import { IbexError } from "@services/ibex/errors"
import { GResponse200 } from "ibex-client"

const CASH = "33333333-3333-4333-8333-333333333333"
const LEGACY = "22222222-2222-4222-8222-222222222222"

const wallet = (id: string, currency: WalletCurrency) => ({ id, currency }) as Wallet
const cash = wallet(CASH, WalletCurrency.Usdt)
const legacy = wallet(LEGACY, WalletCurrency.Usd)

type Row = { id: string; accountId: string; createdAt: string; currencyId: number }

const START = Date.parse("2026-06-01T00:00:00.000Z")
const row = (accountId: string, id: string, minute: number, currencyId = 29): Row => ({
  id,
  accountId,
  currencyId,
  createdAt: new Date(START + minute * 60_000).toISOString(),
})

// `count` rows, newest first: `<prefix>-<count - 1>` down to `<prefix>-0`.
const history = (accountId: string, prefix: string, count: number, step = 1) =>
  Array.from({ length: count }, (_, i) =>
    row(accountId, `${prefix}-${count - 1 - i}`, (count - 1 - i) * step),
  )

// IBEX as documented: `limit` rows from `page * limit`, newest settled first.
const ibex = (accounts: Record<string, Row[] | IbexError>) =>
  jest
    .mocked(Ibex.getAccountTransactions)
    .mockImplementation(async ({ account_id, page = 0, limit = 0 }) => {
      const rows = accounts[account_id]
      if (rows instanceof IbexError) return rows
      const slice = limit === 0 ? rows : rows.slice(page * limit, (page + 1) * limit)
      return slice.map((r) => ({
        ...r,
        amount: 1,
        transactionTypeId: 1,
      })) as GResponse200
    })

const load = async (wallets: Wallet[], args: PaginationArgs) => {
  const checked = checkedTransactionsConnectionArgs({ ...args })
  if (checked instanceof Error) throw checked
  const { result, error } = await getTransactionsForWallets({
    wallets,
    paginationArgs: checked,
  })
  if (error) throw error
  if (!result) throw new Error("no result")
  const { edges, pageInfo } = connectionFromTransactionsPage(result, checked)
  return { ids: edges.map(({ node }) => node.id), edges, pageInfo }
}

const loadAll = async (wallets: Wallet[], first: number) => {
  const pages: string[][] = []
  let after: string | undefined
  for (let i = 0; i < 100; i++) {
    const { ids, pageInfo } = await load(wallets, { first, after })
    pages.push(ids)
    if (!pageInfo.hasNextPage) return pages
    after = pageInfo.endCursor ?? undefined
  }
  throw new Error("paging never ended")
}

beforeEach(() => {
  jest.mocked(Ibex.getAccountTransactions).mockReset()
  mockListOpenPending.mockReset().mockResolvedValue([])
})

describe("wallet history paging", () => {
  it("reaches every row past the first 100, each once and in order", async () => {
    const rows = history(CASH, "tx", 257)
    ibex({ [CASH]: rows })

    for (const first of [20, 100]) {
      const pages = await loadAll([cash], first)
      expect(pages.flat()).toEqual(rows.map(({ id }) => id))
      expect(pages.slice(0, -1).every((ids) => ids.length === first)).toBe(true)
    }
  })

  it("asks IBEX once per page while nothing new arrives", async () => {
    ibex({ [CASH]: history(CASH, "tx", 250) })
    const pages = await loadAll([cash], 20)
    expect(pages).toHaveLength(13)
    expect(Ibex.getAccountTransactions).toHaveBeenCalledTimes(13)
  })

  it("reports no next page when the list ends exactly at the page", async () => {
    ibex({ [CASH]: history(CASH, "tx", 20) })
    const { ids, pageInfo } = await load([cash], { first: 20 })
    expect(ids).toHaveLength(20)
    expect(pageInfo.hasNextPage).toBe(false)
  })

  it("answers an empty history with no cursor and no next page", async () => {
    ibex({ [CASH]: [] })
    const { ids, pageInfo } = await load([cash], { first: 20 })
    expect(ids).toEqual([])
    expect(pageInfo).toMatchObject({ hasNextPage: false, endCursor: null })
  })

  it("merges the active and the legacy wallet by time across pages", async () => {
    const active = history(CASH, "active", 45, 3)
    const archive = history(LEGACY, "legacy", 70, 2).map((r) => ({ ...r, currencyId: 3 }))
    ibex({ [CASH]: active, [LEGACY]: archive })

    const ids = (await loadAll([cash, legacy], 20)).flat()

    expect(new Set(ids).size).toBe(115)
    const time = new Map([...active, ...archive].map((r) => [r.id, r.createdAt]))
    const times = ids.map((id) => time.get(id) as string)
    expect(times).toEqual([...times].sort().reverse())
  })

  it.each([1, 5, 30, 60, 350])(
    "neither repeats nor skips rows when %i payments arrive between pages",
    async (arrivals) => {
      const rows = history(CASH, "tx", 60)
      ibex({ [CASH]: rows })
      const page1 = await load([cash], { first: 20 })

      const newer = Array.from({ length: arrivals }, (_, i) =>
        row(CASH, `new-${i}`, 10_000 - i),
      )
      ibex({ [CASH]: [...newer, ...rows] })
      const page2 = await load([cash], {
        first: 20,
        after: page1.pageInfo.endCursor,
      })

      expect(page2.ids).toEqual(rows.slice(20, 40).map(({ id }) => id))
      expect(page2.pageInfo.hasNextPage).toBe(true)
    },
  )

  it("continues by time when the last shown row is not found", async () => {
    const rows = history(CASH, "tx", 60)
    ibex({ [CASH]: rows })
    const { pageInfo } = await load([cash], { first: 20 })
    ibex({ [CASH]: [row(CASH, "new", 10_000), ...rows.filter((_, i) => i !== 19)] })
    const page2 = await load([cash], { first: 20, after: pageInfo.endCursor })
    expect(page2.ids).toEqual(rows.slice(20, 40).map(({ id }) => id))
  })

  it("leaves out a payment to another wallet that settled after the first page", async () => {
    const archive = history(LEGACY, "legacy", 40).map((r) => ({ ...r, currencyId: 3 }))
    ibex({ [CASH]: [], [LEGACY]: archive })
    const { pageInfo } = await load([cash, legacy], { first: 20 })

    ibex({ [CASH]: [row(CASH, "was-pending", 10_000)], [LEGACY]: archive })
    const page2 = await load([cash, legacy], { first: 20, after: pageInfo.endCursor })
    expect(page2.ids).toEqual(archive.slice(20).map(({ id }) => id))
  })

  it("never asks for more rows at once than IBEX is known to return", async () => {
    ibex({ [CASH]: history(CASH, "tx", 450) })
    await loadAll([cash], 100)
    const limits = jest
      .mocked(Ibex.getAccountTransactions)
      .mock.calls.map(([{ limit }]) => limit as number)
    expect(Math.max(...limits)).toBe(100)
  })

  it("does not read wallets whose rows it cannot list", async () => {
    ibex({ [CASH]: history(CASH, "tx", 2) })
    const btc = wallet("11111111-1111-4111-8111-111111111111", WalletCurrency.Btc)
    const { ids } = await load([btc, cash], { first: 20 })
    expect(ids).toEqual(["tx-1", "tx-0"])
    expect(Ibex.getAccountTransactions).toHaveBeenCalledTimes(1)
  })

  it("continues from any row's cursor", async () => {
    const rows = history(CASH, "tx", 60)
    ibex({ [CASH]: rows })
    const { edges } = await load([cash], { first: 20 })
    const next = await load([cash], { first: 5, after: edges[6].cursor })
    expect(next.ids).toEqual(rows.slice(7, 12).map(({ id }) => id))
  })

  it("moves settled rows that pending ones push out to the next page", async () => {
    const rows = history(CASH, "tx", 30)
    ibex({ [CASH]: rows })
    mockListOpenPending.mockResolvedValue([
      {
        ibexTransactionId: "pending-1",
        walletId: CASH,
        transactionTypeId: 3,
        amount: 1,
        createdAt: new Date(START),
      },
    ])
    const page1 = await load([cash], { first: 20 })
    expect(page1.ids).toEqual(["pending-1", ...rows.slice(0, 19).map(({ id }) => id)])

    const page2 = await load([cash], { first: 20, after: page1.pageInfo.endCursor })
    expect(page2.ids).toEqual(rows.slice(19).map(({ id }) => id))

    const afterPending = await load([cash], { first: 3, after: page1.edges[0].cursor })
    expect(afterPending.ids).toEqual(rows.slice(0, 3).map(({ id }) => id))
  })

  it("passes over rows that cannot be shown", async () => {
    const rows = history(CASH, "tx", 6).map((r, i) =>
      i < 2 ? { ...r, currencyId: 0 } : r,
    )
    ibex({ [CASH]: rows })
    const pages = await loadAll([cash], 2)
    expect(pages.flat()).toEqual(["tx-3", "tx-2", "tx-1", "tx-0"])
    expect(pages.every((ids) => ids.length > 0)).toBe(true)
  })

  describe("when IBEX fails", () => {
    const failure = (httpCode?: number) =>
      Object.assign(new IbexError(new Error("ibex")), { httpCode })

    it("shows the other wallet on the first page and reports more to load", async () => {
      ibex({ [CASH]: history(CASH, "tx", 3), [LEGACY]: failure(500) })
      const page = await load([cash, legacy], { first: 20 })
      expect(page.ids).toHaveLength(3)
      expect(page.pageInfo.hasNextPage).toBe(true)
      await expect(
        load([cash, legacy], { first: 20, after: page.pageInfo.endCursor }),
      ).rejects.toBeInstanceOf(IbexError)
    })

    it("treats a wallet IBEX does not know as empty", async () => {
      ibex({ [CASH]: history(CASH, "tx", 25), [LEGACY]: failure(404) })
      expect((await loadAll([cash, legacy], 20)).flat()).toHaveLength(25)
    })
  })
})

describe("history cursor", () => {
  it("round-trips", () => {
    const position = {
      until: START,
      wallets: {
        [CASH]: { shown: 20, lastId: "tx-1" },
        [LEGACY]: { shown: 0, lastId: "" },
      },
    }
    expect(decodeIbexHistoryCursor(encodeIbexHistoryCursor(position))).toEqual(position)
  })

  const forged = (value: unknown) =>
    "h1." + Buffer.from(JSON.stringify(value)).toString("base64url")

  it.each([
    ["an IBEX id", CASH],
    ["a Mongo id", "0123456789abcdef01234567"],
    ["not JSON", "h1.abc"],
    ["not a list", forged({ a: 1 })],
    ["no time", forged([[CASH, 1, "tx"]])],
    ["a position without its row", forged([1, [CASH, 3, ""]])],
    ["a negative position", forged([1, [CASH, -1, "tx"]])],
    ["a fractional position", forged([1, [CASH, 1.5, "tx"]])],
    ["a huge position", forged([1, [CASH, 1e12, "tx"]])],
    ["an id with other characters", forged([1, ["../x", 1, "tx"]])],
    ["too many wallets", forged([1, ...Array(21).fill([CASH, 1, "tx"])])],
  ])("refuses %s", (_label, after) => {
    expect(decodeIbexHistoryCursor(after)).toBeUndefined()
    expect(checkedTransactionsConnectionArgs({ first: 20, after })).toBeInstanceOf(Error)
  })

  it("refuses `after` together with `last`", () => {
    const after = encodeIbexHistoryCursor({ until: 1, wallets: {} })
    expect(checkedTransactionsConnectionArgs({ last: 20, after })).toBeInstanceOf(Error)
  })

  it("never reads a wallet that only the cursor names", async () => {
    ibex({ [CASH]: history(CASH, "tx", 5) })
    const after = encodeIbexHistoryCursor({
      until: Date.now(),
      wallets: { [LEGACY]: { shown: 1, lastId: "x" } },
    })
    await load([cash], { first: 20, after })
    expect(
      jest.mocked(Ibex.getAccountTransactions).mock.calls.map(([a]) => a.account_id),
    ).toEqual([CASH])
  })
})

describe("ibexPageCovering", () => {
  it("covers the range with one page, up to the limit", () => {
    for (const size of [2, 21, 22, 50]) {
      for (let start = 0; start < 1_000; start += 7) {
        const { page, limit } = ibexPageCovering(start, start + size - 1)
        expect(limit).toBeLessThanOrEqual(100)
        expect(page * limit).toBeLessThanOrEqual(start)
        const end = limit < 100 ? start + size : start + 1
        expect((page + 1) * limit).toBeGreaterThanOrEqual(end)
      }
    }
  })
})
