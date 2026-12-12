jest.mock("@services/ibex/client", () => ({
  __esModule: true,
  default: { getAccountTransactions: jest.fn() },
}))
jest.mock("@services/grid", () => ({}))

const mockFindCardLoads = jest.fn()
jest.mock("@services/mongoose/grid-card-loads", () => ({
  findCardLoadsByDebitTransactionIds: (...args: unknown[]) => mockFindCardLoads(...args),
}))

const mockListOpenPending = jest.fn()
jest.mock("@services/mongoose/ibex-onchain-pending-receives", () => ({
  ...jest.requireActual("@services/mongoose/ibex-onchain-pending-receives"),
  IbexOnChainPendingReceivesRepository: () => ({
    listOpenByWalletIds: (...args: unknown[]) => mockListOpenPending(...args),
  }),
}))

const mockGridConfig = {
  enabled: true,
  load: { enabled: true },
}
jest.mock("@config", () => ({
  ...jest.requireActual("@config"),
  get GridConfig() {
    return mockGridConfig
  },
}))

import { getTransactionsForWallets } from "@app/wallets/get-transactions-for-wallet"
import { WalletCurrency } from "@domain/shared"
import { WalletType } from "@domain/wallets"
import Ibex from "@services/ibex/client"
import type { IGridCardLoadRecord } from "@services/mongoose/schema"
import { GResponse200 } from "ibex-client"

const accountId = "account-id" as AccountId

const wallet = ({ id }: { id: string }): Wallet =>
  ({
    id: id as WalletId,
    accountId,
    currency: WalletCurrency.Usd,
    type: WalletType.Checking,
    onChainAddressIdentifiers: [],
    onChainAddresses: () => [],
    lnurlp: `lnurlp-${id}` as Lnurl,
  }) as Wallet

const walletA = wallet({ id: "wallet-a" })
const walletB = wallet({ id: "wallet-b" })

const usdCurrencyId = 3

const sendRow = (id: string, walletId: WalletId, amount = 5) => ({
  id,
  accountId: walletId,
  amount,
  currencyId: usdCurrencyId,
  transactionTypeId: 2,
  createdAt: "2026-12-01T00:00:00.000Z",
})

const receiveRow = (id: string, walletId: WalletId, amount = 5) => ({
  id,
  accountId: walletId,
  amount,
  currencyId: usdCurrencyId,
  transactionTypeId: 1,
  createdAt: "2026-12-01T00:00:00.000Z",
})

const loadFor = (transactionId: string, walletId: string): IGridCardLoadRecord =>
  ({
    loadId: `load-${transactionId}`,
    accountId,
    clientKey: "key-0001-abcd",
    amountCents: 500,
    currency: "USD",
    route: "legacy_usd",
    userWalletId: walletId,
    state: "CREDITED",
    open: false,
    version: 1,
    debit: { transactionId },
    createdAt: new Date("2026-12-01T00:00:00.000Z"),
    updatedAt: new Date("2026-12-01T00:00:00.000Z"),
  }) as IGridCardLoadRecord

const run = async ({
  rowsByWallet,
}: {
  rowsByWallet: Record<string, unknown[]>
}): Promise<IbexTransaction[]> => {
  jest.mocked(Ibex.getAccountTransactions).mockImplementation(async ({ account_id }) => {
    return (rowsByWallet[account_id as string] ?? []) as GResponse200
  })
  const result = await getTransactionsForWallets({
    wallets: [walletA, walletB],
    paginationArgs: { first: 20 },
  })
  if (!result.result) throw new Error("no result")
  return result.result.slice
}

const lightningVia = (transaction: IbexTransaction) => {
  if (transaction.settlementVia.type !== "lightning") throw new Error("not lightning")
  return transaction.settlementVia
}

beforeEach(() => {
  mockGridConfig.enabled = true
  mockGridConfig.load.enabled = true
  jest.mocked(Ibex.getAccountTransactions).mockReset()
  mockFindCardLoads.mockReset()
  mockFindCardLoads.mockResolvedValue([])
  mockListOpenPending.mockReset()
  mockListOpenPending.mockResolvedValue([])
})

describe("card load history label", () => {
  it("labels only the matching send row", async () => {
    mockFindCardLoads.mockImplementation(
      async ({
        userWalletId,
        transactionIds,
      }: {
        userWalletId: string
        transactionIds: string[]
      }) =>
        userWalletId === walletA.id && transactionIds.includes("send-a-1")
          ? [loadFor("send-a-1", walletA.id)]
          : [],
    )

    const transactions = await run({
      rowsByWallet: {
        [walletA.id]: [
          sendRow("send-a-1", walletA.id),
          sendRow("send-a-2", walletA.id),
          receiveRow("recv-a-1", walletA.id),
        ],
        [walletB.id]: [sendRow("send-b-1", walletB.id)],
      },
    })

    const labelled = transactions.find((transaction) => transaction.id === "send-a-1")
    const otherSend = transactions.find((transaction) => transaction.id === "send-a-2")
    const receive = transactions.find((transaction) => transaction.id === "recv-a-1")
    if (!labelled || !otherSend || !receive) throw new Error("missing rows")

    expect(labelled.memo).toBe("Visa card")
    expect(labelled.settlementVia).not.toHaveProperty("flashCounterpartyLookup")
    expect(otherSend.memo).toBeNull()
    expect(lightningVia(otherSend)).toHaveProperty("flashCounterpartyLookup")
    expect(receive.memo).toBeNull()
    expect(lightningVia(receive)).toHaveProperty("flashCounterpartyLookup")
  })

  it("leaves a receive row with the same id untouched", async () => {
    mockFindCardLoads.mockResolvedValue([loadFor("shared-id", walletA.id)])

    const transactions = await run({
      rowsByWallet: {
        [walletA.id]: [
          sendRow("shared-id", walletA.id),
          receiveRow("shared-id", walletA.id),
        ],
      },
    })

    const send = transactions.find(
      (transaction) => transaction.id === "shared-id" && transaction.settlementAmount < 0,
    )
    const receive = transactions.find(
      (transaction) => transaction.id === "shared-id" && transaction.settlementAmount > 0,
    )
    if (!send || !receive) throw new Error("missing rows")

    expect(send.memo).toBe("Visa card")
    expect(send.settlementVia).not.toHaveProperty("flashCounterpartyLookup")
    expect(receive.memo).toBeNull()
    expect(lightningVia(receive)).toHaveProperty("flashCounterpartyLookup")
  })

  it("does nothing when loading is off", async () => {
    mockGridConfig.load.enabled = false

    const transactions = await run({
      rowsByWallet: {
        [walletA.id]: [sendRow("send-a-1", walletA.id)],
      },
    })

    expect(mockFindCardLoads).not.toHaveBeenCalled()
    const [send] = transactions
    expect(send.memo).toBeNull()
    expect(lightningVia(send)).toHaveProperty("flashCounterpartyLookup")
  })

  it("returns the page unchanged when the repository fails", async () => {
    mockFindCardLoads.mockResolvedValue(new Error("store down"))

    const transactions = await run({
      rowsByWallet: {
        [walletA.id]: [sendRow("send-a-1", walletA.id)],
      },
    })

    expect(transactions).toHaveLength(1)
    const [send] = transactions
    expect(send.memo).toBeNull()
    expect(lightningVia(send)).toHaveProperty("flashCounterpartyLookup")
  })

  it("makes one call per wallet per page", async () => {
    const transactions = await run({
      rowsByWallet: {
        [walletA.id]: [sendRow("send-a-1", walletA.id), sendRow("send-a-2", walletA.id)],
        [walletB.id]: [sendRow("send-b-1", walletB.id)],
      },
    })

    expect(transactions).toHaveLength(3)
    expect(mockFindCardLoads).toHaveBeenCalledTimes(2)
    expect(mockFindCardLoads).toHaveBeenCalledWith({
      userWalletId: walletA.id,
      transactionIds: ["send-a-1", "send-a-2"],
    })
    expect(mockFindCardLoads).toHaveBeenCalledWith({
      userWalletId: walletB.id,
      transactionIds: ["send-b-1"],
    })
  })
})
