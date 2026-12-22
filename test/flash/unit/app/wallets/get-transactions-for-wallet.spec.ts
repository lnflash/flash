const mockListOpenPending = jest.fn()

jest.mock("@services/mongoose/ibex-onchain-pending-receives", () => ({
  ...jest.requireActual("@services/mongoose/ibex-onchain-pending-receives"),
  IbexOnChainPendingReceivesRepository: () => ({
    listOpenByWalletIds: (...args: unknown[]) => mockListOpenPending(...args),
  }),
}))

jest.mock("@services/ibex/client", () => ({
  __esModule: true,
  default: {
    getAccountTransactions: jest.fn(),
  },
}))

import {
  getTransactionsForWallets,
  toWalletTransactions,
} from "@app/wallets/get-transactions-for-wallet"
import { encodeIbexHistoryCursor } from "@app/wallets/ibex-history-cursor"
import { WalletCurrency } from "@domain/shared"
import { OnChainNetwork, TxStatus, WalletType } from "@domain/wallets"
import Ibex from "@services/ibex/client"
import { baseLogger } from "@services/logger"
import { GResponse200 } from "ibex-client"

const accountId = "account-id" as AccountId

const wallet = ({ id, currency }: { id: string; currency: WalletCurrency }): Wallet =>
  ({
    id: id as WalletId,
    accountId,
    currency,
    type: WalletType.Checking,
    onChainAddressIdentifiers: [],
    onChainAddresses: () => [],
    lnurlp: `lnurlp-${id}` as Lnurl,
  }) as Wallet

describe("toWalletTransactions", () => {
  it("maps IBEX USDT currency id to USDT wallet currency with integer cents", () => {
    const transactions = toWalletTransactions([
      {
        id: "trx-id-1",
        accountId: "wallet-id",
        amount: 0.17531,
        currencyId: 29,
        transactionTypeId: 1,
        createdAt: "2026-05-13T00:00:00.000Z",
      },
      {
        id: "trx-id-2",
        accountId: "wallet-id",
        amount: 9.824690376349,
        currencyId: 29,
        transactionTypeId: 1,
        createdAt: "2026-05-13T00:00:00.000Z",
      },
    ] as GResponse200)

    expect(transactions).toHaveLength(2)
    expect(transactions[0].settlementCurrency).toBe(WalletCurrency.Usdt)
    expect(transactions[0].settlementAmount).toBe(18)
    expect(transactions[1].settlementAmount).toBe(982)
    expect(
      transactions.reduce((sum, transaction) => sum + transaction.settlementAmount, 0),
    ).toBe(1_000)
  })

  it("maps IBEX USDT send amounts to negative integer cents", () => {
    const [transaction] = toWalletTransactions([
      {
        id: "trx-id",
        accountId: "wallet-id",
        amount: 0.5,
        networkFee: 0.000001,
        currencyId: 29,
        transactionTypeId: 2,
        createdAt: "2026-05-13T00:00:00.000Z",
      },
    ] as GResponse200)

    expect(transaction.settlementCurrency).toBe(WalletCurrency.Usdt)
    expect(transaction.settlementAmount).toBe(-50)
    expect(transaction.settlementDisplayAmount).toBe("-0.5")
    expect(transaction.settlementFee).toBe(0)
  })

  it("maps IBEX crypto send transaction type to outgoing on-chain USDT", () => {
    const [transaction] = toWalletTransactions([
      {
        id: "crypto-send-trx-id",
        accountId: "wallet-id",
        amount: 2.5,
        networkFee: 0.179554,
        currencyId: 29,
        transactionTypeId: 10,
        createdAt: "2026-06-17T05:42:53.512218Z",
      },
    ] as GResponse200)

    expect(transaction.settlementCurrency).toBe(WalletCurrency.Usdt)
    expect(transaction.settlementAmount).toBe(-250)
    expect(transaction.settlementDisplayAmount).toBe("-2.5")
    expect(transaction.settlementFee).toBe(18)
    expect(transaction.settlementDisplayFee).toBe("0.179554")
    expect(transaction.initiationVia.type).toBe("onchain")
    expect(transaction.settlementVia.type).toBe("onchain")
  })

  it("maps IBEX crypto receive transaction type to incoming on-chain USDT", () => {
    const [transaction] = toWalletTransactions([
      {
        id: "crypto-receive-trx-id",
        accountId: "wallet-id",
        amount: 2.5,
        currencyId: 29,
        transactionTypeId: 9,
        createdAt: "2026-07-17T16:30:00.000Z",
      },
    ] as GResponse200)

    expect(transaction.settlementCurrency).toBe(WalletCurrency.Usdt)
    expect(transaction.settlementAmount).toBe(250)
    expect(transaction.settlementDisplayAmount).toBe("2.5")
    expect(transaction.initiationVia.type).toBe("onchain")
    expect(transaction.settlementVia.type).toBe("onchain")
  })

  it("maps IBEX taproot types to on-chain with send rendered negative", () => {
    const [received, sent] = toWalletTransactions([
      {
        id: "taproot-receive",
        accountId: "wallet-id",
        amount: 100,
        currencyId: 3,
        transactionTypeId: 11,
        createdAt: "2026-07-17T16:30:00.000Z",
      },
      {
        id: "taproot-send",
        accountId: "wallet-id",
        amount: 100,
        currencyId: 3,
        transactionTypeId: 12,
        createdAt: "2026-07-17T16:30:00.000Z",
      },
    ] as GResponse200)

    expect(received.settlementAmount).toBe(100)
    expect(received.initiationVia.type).toBe("onchain")
    expect(sent.settlementAmount).toBe(-100)
    expect(sent.settlementDisplayAmount).toBe("-100")
    expect(sent.initiationVia.type).toBe("onchain")
  })

  it("carries the on-chain network from the IBEX type id", () => {
    const rows = [3, 4, 9, 10, 11, 12].map((transactionTypeId) => ({
      id: `trx-${transactionTypeId}`,
      accountId: "wallet-id",
      amount: 1,
      currencyId: 3,
      transactionTypeId,
      createdAt: "2026-07-17T16:30:00.000Z",
    }))

    const networks = toWalletTransactions(rows as GResponse200).map(
      (trx) => (trx.initiationVia as InitiationViaOnChain).network,
    )

    expect(networks).toEqual([
      OnChainNetwork.Bitcoin,
      OnChainNetwork.Bitcoin,
      OnChainNetwork.Usdt,
      OnChainNetwork.Usdt,
      OnChainNetwork.Taproot,
      OnChainNetwork.Taproot,
    ])
  })

  it("sets no on-chain network on Lightning, bank and unknown type ids", () => {
    const errorSpy = jest.spyOn(baseLogger, "error").mockImplementation()
    const typeIds = [1, 2, 5, 6, 7, 8, 13, 99, undefined]

    const transactions = toWalletTransactions(
      typeIds.map((transactionTypeId, i) => ({
        id: `trx-${i}`,
        accountId: "wallet-id",
        amount: 1,
        currencyId: 3,
        transactionTypeId,
        createdAt: "2026-07-17T16:30:00.000Z",
      })) as GResponse200,
    )

    expect(transactions).toHaveLength(typeIds.length)
    for (const transaction of transactions) {
      expect(transaction.initiationVia.type).not.toBe("onchain")
      expect(transaction.initiationVia).not.toHaveProperty("network")
    }

    errorSpy.mockRestore()
  })

  it("defaults omitted IBEX USDT amount and network fee to zero cents", () => {
    const [transaction] = toWalletTransactions([
      {
        id: "trx-id",
        accountId: "wallet-id",
        currencyId: 29,
        transactionTypeId: 1,
        createdAt: "2026-05-13T00:00:00.000Z",
      },
    ] as GResponse200)

    expect(transaction.settlementCurrency).toBe(WalletCurrency.Usdt)
    expect(transaction.settlementAmount).toBe(0)
    expect(transaction.settlementFee).toBe(0)
  })

  it("logs USDT conversion errors with error details", () => {
    const errorSpy = jest.spyOn(baseLogger, "error").mockImplementation()

    const [transaction] = toWalletTransactions([
      {
        id: "trx-id",
        accountId: "wallet-id",
        amount: Number.NaN,
        currencyId: 29,
        transactionTypeId: 1,
        createdAt: "2026-05-13T00:00:00.000Z",
      },
    ] as GResponse200)

    expect(transaction.settlementAmount).toBe(0)
    expect(errorSpy).toHaveBeenCalledWith(
      expect.objectContaining({ err: expect.any(Error), amount: expect.any(Number) }),
      "Failed to parse IBEX USDT amount",
    )

    errorSpy.mockRestore()
  })

  it("keeps IBEX USD amounts in integer cents", () => {
    const [transaction] = toWalletTransactions([
      {
        id: "trx-id",
        accountId: "wallet-id",
        amount: 500,
        networkFee: 12,
        currencyId: 3,
        transactionTypeId: 1,
        createdAt: "2026-05-13T00:00:00.000Z",
      },
    ] as GResponse200)

    expect(transaction.settlementCurrency).toBe(WalletCurrency.Usd)
    expect(transaction.settlementAmount).toBe(500)
    expect(transaction.settlementFee).toBe(12)
  })

  it("excludes transactions with unknown IBEX currency ids from the list", () => {
    const errorSpy = jest.spyOn(baseLogger, "error").mockImplementation()

    const transactions = toWalletTransactions([
      {
        id: "trx-id",
        accountId: "wallet-id",
        amount: 100,
        currencyId: 999,
        transactionTypeId: 1,
        createdAt: "2026-05-13T00:00:00.000Z",
      },
    ] as GResponse200)

    expect(transactions).toHaveLength(0)
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining("Failed to parse Ibex transaction currency"),
    )

    errorSpy.mockRestore()
  })

  it("maps unknown IBEX transaction type ids to intraledger with valid amounts", () => {
    const errorSpy = jest.spyOn(baseLogger, "error").mockImplementation()

    const [transaction] = toWalletTransactions([
      {
        id: "trx-id",
        accountId: "wallet-id",
        amount: 250,
        networkFee: 1,
        currencyId: 3,
        transactionTypeId: 99,
        createdAt: "2026-05-13T00:00:00.000Z",
      },
    ] as GResponse200)

    expect(transaction.settlementCurrency).toBe(WalletCurrency.Usd)
    expect(transaction.settlementAmount).toBe(250)
    expect(transaction.settlementFee).toBe(1)
    expect(transaction.initiationVia.type).toBe("intraledger")
    expect(transaction.settlementVia.type).toBe("intraledger")
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining("Failed to parse Ibex transaction type"),
    )

    errorSpy.mockRestore()
  })

  it("never emits via types outside the GraphQL union members", () => {
    const resolvable = ["intraledger", "lightning", "onchain"]

    const transactions = toWalletTransactions(
      [3, 29].flatMap((currencyId) =>
        [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 99, undefined].map(
          (transactionTypeId, i) => ({
            id: `trx-${currencyId}-${i}`,
            accountId: "wallet-id",
            amount: 10,
            currencyId,
            transactionTypeId,
            createdAt: "2026-05-13T00:00:00.000Z",
          }),
        ),
      ) as GResponse200,
    )

    expect(transactions).toHaveLength(28)
    for (const transaction of transactions) {
      expect(resolvable).toContain(transaction.initiationVia.type)
      expect(resolvable).toContain(transaction.settlementVia.type)
    }
  })

  it("keeps IBEX bank/funding ops (5-8) on the logged intraledger fallback", () => {
    const errorSpy = jest.spyOn(baseLogger, "error").mockImplementation()

    const transactions = toWalletTransactions(
      [5, 6, 7, 8].map((transactionTypeId) => ({
        id: `trx-${transactionTypeId}`,
        accountId: "wallet-id",
        amount: 10,
        currencyId: 3,
        transactionTypeId,
        createdAt: "2026-05-13T00:00:00.000Z",
      })) as GResponse200,
    )

    expect(transactions).toHaveLength(4)
    for (const transaction of transactions) {
      expect(transaction.initiationVia.type).toBe("intraledger")
      expect(transaction.settlementVia.type).toBe("intraledger")
    }

    const fallbackLogs = errorSpy.mock.calls.filter(
      ([msg]) =>
        typeof msg === "string" && msg.includes("Failed to parse Ibex transaction type"),
    )
    expect(fallbackLogs).toHaveLength(4)
    for (const typeId of [5, 6, 7, 8]) {
      expect(
        fallbackLogs.some(([msg]) =>
          (msg as string).includes(`transactionTypeId: ${typeId}`),
        ),
      ).toBe(true)
    }

    errorSpy.mockRestore()
  })
})

describe("getTransactionsForWallets", () => {
  beforeEach(() => {
    jest.mocked(Ibex.getAccountTransactions).mockReset()
    mockListOpenPending.mockReset()
    mockListOpenPending.mockResolvedValue([])
  })

  it("concatenates active wallet history before the legacy archive wallet history", async () => {
    const activeSettlementWallet = wallet({
      id: "33333333-3333-4333-8333-333333333333",
      currency: WalletCurrency.Usdt,
    })
    const legacyUsdWallet = wallet({
      id: "22222222-2222-4222-8222-222222222222",
      currency: WalletCurrency.Usd,
    })

    jest
      .mocked(Ibex.getAccountTransactions)
      .mockImplementation(async ({ account_id }) => {
        if (account_id === activeSettlementWallet.id) {
          return [
            {
              id: "active-newer",
              accountId: activeSettlementWallet.id,
              amount: 100,
              currencyId: 29,
              transactionTypeId: 1,
              createdAt: "2026-06-01T00:00:00.000Z",
            },
          ] as GResponse200
        }

        return [
          {
            id: "legacy-archive-older",
            accountId: legacyUsdWallet.id,
            amount: 200,
            currencyId: 3,
            transactionTypeId: 1,
            createdAt: "2026-05-01T00:00:00.000Z",
          },
        ] as GResponse200
      })

    const result = await getTransactionsForWallets({
      wallets: [activeSettlementWallet, legacyUsdWallet],
      paginationArgs: { first: 20 },
    })

    expect(Ibex.getAccountTransactions).toHaveBeenNthCalledWith(1, {
      account_id: activeSettlementWallet.id,
      limit: 27,
      page: 0,
      sort: "settledAt",
    })
    expect(Ibex.getAccountTransactions).toHaveBeenNthCalledWith(2, {
      account_id: legacyUsdWallet.id,
      limit: 27,
      page: 0,
      sort: "settledAt",
    })
    expect(result.result?.slice.map((transaction) => transaction.id)).toEqual([
      "active-newer",
      "legacy-archive-older",
    ])
  })
})

// ENG-925: an on-chain receive the IBEX webhook has seen but IBEX does not list
// yet shows as PENDING at the top of the first page.
describe("getTransactionsForWallets: pending on-chain receives", () => {
  const usdtWallet = wallet({
    id: "44444444-4444-4444-8444-444444444444",
    currency: WalletCurrency.Usdt,
  })
  const otherWallet = wallet({
    id: "55555555-5555-4555-8555-555555555555",
    currency: WalletCurrency.Usdt,
  })
  const TXID = "a".repeat(64)

  const pendingRecord = (
    overrides: Partial<IbexOnChainPendingReceiveRecord> = {},
  ): IbexOnChainPendingReceiveRecord => ({
    ibexTransactionId: "ibex-onchain-1",
    walletId: usdtWallet.id,
    walletCurrency: WalletCurrency.Usdt,
    amount: 12.5,
    currencyId: 29,
    transactionTypeId: 3,
    amountSat: 12_000,
    txid: TXID,
    address: "bc1qexampleaddress",
    confirmations: 0,
    status: "MEMPOOL",
    final: false,
    createdAt: new Date("2026-12-10T12:00:00.000Z"),
    updatedAt: new Date("2026-12-10T12:00:00.000Z"),
    expireAt: new Date("2026-12-24T12:00:00.000Z"),
    ...overrides,
  })

  const settledRow = {
    id: "settled-older",
    accountId: usdtWallet.id,
    amount: 5,
    currencyId: 29,
    transactionTypeId: 1,
    createdAt: "2026-12-01T00:00:00.000Z",
  }

  beforeEach(() => {
    jest.mocked(Ibex.getAccountTransactions).mockReset()
    jest
      .mocked(Ibex.getAccountTransactions)
      .mockResolvedValue([settledRow] as GResponse200)
    mockListOpenPending.mockReset()
    // The store is keyed by wallet: it returns only the asked wallets' rows.
    mockListOpenPending.mockImplementation(async ({ walletIds }) =>
      [pendingRecord()].filter((r) => walletIds.includes(r.walletId)),
    )
  })

  it("prepends the open receive as a PENDING on-chain receive on the first page", async () => {
    const result = await getTransactionsForWallets({
      wallets: [usdtWallet],
      paginationArgs: { first: 20 },
    })

    const slice = result.result?.slice ?? []
    expect(slice.map((t) => t.id)).toEqual(["ibex-onchain-1", "settled-older"])
    expect(result.result?.total).toBe(2)

    const pending = slice[0] as WalletOnChainSettledTransaction
    expect(pending.status).toBe(TxStatus.Pending)
    expect(pending.settlementCurrency).toBe(WalletCurrency.Usdt)
    // USDT 12.5 maps to integer cents exactly as a settled USDT row does,
    // and is positive so the resolver reports direction RECEIVE.
    expect(pending.settlementAmount).toBe(1250)
    expect(pending.settlementDisplayAmount).toBe("12.5")
    expect(pending.settlementFee).toBe(0)
    expect(pending.settlementVia).toEqual({
      type: "onchain",
      transactionHash: TXID,
      vout: undefined,
    })
    expect(pending.initiationVia).toEqual({
      type: "onchain",
      address: "bc1qexampleaddress",
      network: OnChainNetwork.Bitcoin,
    })
    expect(pending.createdAt).toEqual(new Date("2026-12-10T12:00:00.000Z"))
    expect(mockListOpenPending).toHaveBeenCalledWith({ walletIds: [usdtWallet.id] })
  })

  it("does not add pending rows past the first page", async () => {
    for (const paginationArgs of [
      {
        first: 20,
        after: encodeIbexHistoryCursor({ until: Date.now(), wallets: {} }),
      },
      { last: 20 },
      { last: 20, before: "0123456789abcdef01234567" },
    ]) {
      const result = await getTransactionsForWallets({
        wallets: [usdtWallet],
        paginationArgs,
      })
      expect(result.result?.slice.map((t) => t.id)).toEqual(["settled-older"])
    }
    expect(mockListOpenPending).not.toHaveBeenCalled()
  })

  it("drops the pending row once IBEX lists the settled transaction", async () => {
    // Same IBEX transaction id.
    jest.mocked(Ibex.getAccountTransactions).mockResolvedValueOnce([
      {
        ...settledRow,
        id: "ibex-onchain-1",
        transactionTypeId: 3,
        createdAt: "2026-12-02T00:00:00.000Z",
      },
      settledRow,
    ] as GResponse200)
    let result = await getTransactionsForWallets({
      wallets: [usdtWallet],
      paginationArgs: { first: 20 },
    })
    expect(result.result?.slice.map((t) => [t.id, t.status])).toEqual([
      ["ibex-onchain-1", "success"],
      ["settled-older", "success"],
    ])

    // Same bitcoin txid on a row whose id differs.
    jest.mocked(Ibex.getAccountTransactions).mockResolvedValueOnce([
      {
        ...settledRow,
        id: "other-id",
        transactionTypeId: 3,
        networkTransactionId: TXID,
      },
    ] as unknown as GResponse200)
    result = await getTransactionsForWallets({
      wallets: [usdtWallet],
      paginationArgs: { first: 20 },
    })
    expect(result.result?.slice.map((t) => t.id)).toEqual(["other-id"])
  })

  it("never shows one wallet's pending receive in another wallet's history", async () => {
    const result = await getTransactionsForWallets({
      wallets: [otherWallet],
      paginationArgs: { first: 20 },
    })
    expect(result.result?.slice.map((t) => t.id)).toEqual(["settled-older"])
  })

  it("keeps the settled history when the pending store fails, and skips it for exports", async () => {
    mockListOpenPending.mockResolvedValueOnce(new Error("mongo down"))
    let result = await getTransactionsForWallets({
      wallets: [usdtWallet],
      paginationArgs: { first: 20 },
    })
    expect(result.result?.slice.map((t) => t.id)).toEqual(["settled-older"])

    mockListOpenPending.mockClear()
    result = await getTransactionsForWallets({
      wallets: [usdtWallet],
      includePendingOnChain: false,
    })
    expect(result.result?.slice.map((t) => t.id)).toEqual(["settled-older"])
    expect(mockListOpenPending).not.toHaveBeenCalled()
  })

  it("drops the pending row when the settled row's id is the webhook's nested ledger id", async () => {
    // The likely live shape: the IBEX list row is the webhook's nested
    // `transaction`, so its id is the ledger id, not the top-level
    // transactionId.
    mockListOpenPending.mockResolvedValueOnce([
      pendingRecord({ ibexLedgerTransactionId: "ledger-id-1", txid: undefined }),
    ])
    jest
      .mocked(Ibex.getAccountTransactions)
      .mockResolvedValueOnce([
        { ...settledRow, id: "ledger-id-1", transactionTypeId: 3 },
      ] as GResponse200)
    const result = await getTransactionsForWallets({
      wallets: [usdtWallet],
      paginationArgs: { first: 20 },
    })
    expect(result.result?.slice.map((t) => [t.id, t.status])).toEqual([
      ["ledger-id-1", "success"],
    ])
  })

  it("shows no pending rows for a BTC wallet, whose settled rows this history does not list", async () => {
    const btcWallet = wallet({
      id: "66666666-6666-4666-8666-666666666666",
      currency: WalletCurrency.Btc,
    })
    mockListOpenPending.mockResolvedValue([
      pendingRecord({ walletId: btcWallet.id, walletCurrency: WalletCurrency.Btc }),
    ])
    jest.mocked(Ibex.getAccountTransactions).mockResolvedValueOnce([] as GResponse200)
    const result = await getTransactionsForWallets({
      wallets: [btcWallet],
      paginationArgs: { first: 20 },
    })
    expect(result.result?.slice).toEqual([])
    expect(mockListOpenPending).not.toHaveBeenCalled()
  })

  it("gives up on a slow pending store after 3 s and shows settled rows only", async () => {
    jest.useFakeTimers()
    try {
      mockListOpenPending.mockReturnValueOnce(new Promise(() => undefined))
      const pending = getTransactionsForWallets({
        wallets: [usdtWallet],
        paginationArgs: { first: 20 },
      })
      await jest.advanceTimersByTimeAsync(3_000)
      const result = await pending
      expect(result.result?.slice.map((t) => t.id)).toEqual(["settled-older"])
    } finally {
      jest.useRealTimers()
    }
  })
})
