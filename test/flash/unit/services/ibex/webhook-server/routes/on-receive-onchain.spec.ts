// ENG-925: the IBEX on-chain webhook tracks each receive until it settles and
// pushes at most once per kind ("incoming" on the first open status,
// "received" on CONFIRMED), however often IBEX calls or retries.

const mockFindWalletById = jest.fn()
const mockFindAccountById = jest.fn()
const mockFindUserById = jest.fn()
const mockOnChainTxReceived = jest.fn()
const mockOnChainTxReceivedPending = jest.fn()
const mockNotifyOpsEvent = jest.fn()

// In-memory stand-in with the repository's semantics (one record per IBEX
// transactionId, open statuses never reopen a final record, one claim per
// push kind). The Mongo query shapes are covered by the repository spec.
type FakeRecord = Record<string, unknown> & { ibexTransactionId: string }
const fakeRecords = new Map<string, FakeRecord>()
const mockUpsertFailure = { error: undefined as Error | undefined }

jest.mock("@services/mongoose/ibex-onchain-pending-receives", () => ({
  IBEX_ONCHAIN_OPEN_STATUSES: ["INITIATED", "MEMPOOL", "BLOCKCHAIN"],
  PENDING_RECEIVE_WALLET_CURRENCIES: ["USD", "USDT"],
  withTimeout: (promise: Promise<unknown>) => promise,
  IbexOnChainPendingReceivesRepository: () => ({
    upsert: async ({
      now = new Date(),
      final,
      ibexTransactionId,
      ...fields
    }: Record<string, unknown> & { ibexTransactionId: string; final: boolean }) => {
      if (mockUpsertFailure.error) return mockUpsertFailure.error
      const existing = fakeRecords.get(ibexTransactionId)
      if (!final && existing?.final) return { notApplied: true }
      const defined = Object.fromEntries(
        Object.entries(fields).filter(([, v]) => v !== undefined),
      )
      const record = {
        ...(existing ?? { ibexTransactionId, createdAt: now }),
        ...defined,
        final,
        updatedAt: now,
      }
      fakeRecords.set(ibexTransactionId, record)
      return { record }
    },
    claimPush: async ({
      ibexTransactionId,
      kind,
    }: {
      ibexTransactionId: string
      kind: "pending" | "received"
    }) => {
      const record = fakeRecords.get(ibexTransactionId)
      const field = kind === "pending" ? "pendingPushSentAt" : "receivedPushSentAt"
      if (!record || record[field]) return false
      record[field] = new Date()
      return true
    },
    listOpenByWalletIds: async ({ walletIds }: { walletIds: string[] }) =>
      [...fakeRecords.values()].filter(
        (r) => !r.final && walletIds.includes(r.walletId as string),
      ),
  }),
}))

jest.mock("@services/ibex/webhook-server/middleware", () => ({
  authenticate: jest.fn((_req, _res, next) => next()),
  logRequest: jest.fn((_req, _res, next) => next()),
  validateIbexIp: jest.fn((_req, _res, next) => next()),
}))

jest.mock("@services/logger", () => ({
  baseLogger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}))

jest.mock("@services/alerts/ops-events", () => ({
  notifyOpsEvent: (...args: unknown[]) => mockNotifyOpsEvent(...args),
}))

jest.mock("@config", () => {
  const original = jest.requireActual("@config")
  return {
    ...original,
    getI18nInstance: () => ({ __: jest.fn(({ phrase }) => phrase) }),
  }
})

jest.mock("@services/mongoose", () => ({
  WalletsRepository: jest.fn(() => ({
    findById: (...args: unknown[]) => mockFindWalletById(...args),
  })),
  AccountsRepository: jest.fn(() => ({
    findById: (...args: unknown[]) => mockFindAccountById(...args),
  })),
  UsersRepository: jest.fn(() => ({
    findById: (...args: unknown[]) => mockFindUserById(...args),
  })),
}))

jest.mock("@services/notifications", () => ({
  NotificationsService: jest.fn(() => ({
    onChainTxReceived: (...args: unknown[]) => mockOnChainTxReceived(...args),
    onChainTxReceivedPending: (...args: unknown[]) =>
      mockOnChainTxReceivedPending(...args),
  })),
}))

jest.mock("@app/prices", () => ({
  getCurrentPriceAsDisplayPriceRatio: jest.fn(async () => new Error("no price")),
}))
jest.mock("@app/users/remove-device-tokens", () => ({ removeDeviceTokens: jest.fn() }))
jest.mock("@services/mongoose/zap-request", () => ({
  ZapRequestModel: { findOne: jest.fn(async () => null) },
}))
jest.mock("@services/nostr/zapPublisher", () => ({
  ZapPublisher: { publishFromWebhook: jest.fn() },
}))
jest.mock("@services/mongoose/payment-split-rules", () => ({
  PaymentSplitRulesRepository: jest.fn(),
}))
jest.mock("@app/payment-splits/build-legs", () => ({ buildLegs: jest.fn() }))
jest.mock("@app/payment-splits/execute-pending-splits", () => ({
  executePendingSplits: jest.fn(),
}))
jest.mock("@app/payment-splits/receive-account", () => ({
  resolveShadow: jest.fn(async () => null),
}))
jest.mock("@domain/locale", () => ({ getLanguageOrDefault: () => "en" }))

import { WalletCurrency } from "@domain/shared"
import { paths, router } from "@services/ibex/webhook-server/routes/on-receive"

const WALLET = "11111111-1111-4111-8111-111111111111"
const TXID = "b".repeat(64)

type Handle = (req: unknown, res: unknown, next: () => void) => unknown

const handlesFor = (path: string): Handle[] => {
  const layer = (
    router.stack as Array<{
      route?: { path: string; stack: Array<{ handle: Handle }> }
    }>
  ).find((l) => l.route?.path === path)
  if (!layer?.route) throw new Error(`no route ${path}`)
  // Skip the rate limiter (first handle); the IBEX guards are mocked through.
  return layer.route.stack.slice(1).map((l) => l.handle)
}

const post = async (body: Record<string, unknown>) => {
  const res = {
    statusCode: 0,
    status(code: number) {
      this.statusCode = code
      return this
    },
    sendStatus(code: number) {
      this.statusCode = code
      return this
    },
    end() {
      return this
    },
  }
  const req = { body } as Record<string, unknown>
  for (const handle of handlesFor(paths.onchain)) {
    let advanced = false
    await handle(req, res, () => {
      advanced = true
    })
    if (!advanced) break
  }
  return res
}

const onchainBody = (status: string, overrides: Record<string, unknown> = {}) => ({
  transactionId: "ibex-onchain-tx-1",
  amountSat: 20_000,
  feeSat: 0,
  status,
  networkTransactionId: TXID,
  blockConfirmations: status === "MEMPOOL" ? 0 : 1,
  destinationAddress: "bc1qexampledestination",
  transaction: {
    accountId: WALLET,
    amount: 12.5,
    currencyId: 29,
    transactionTypeId: 3,
  },
  ...overrides,
})

const openRecords = () =>
  [...fakeRecords.values()].filter((r) => !r.final && r.walletId === WALLET)

beforeEach(() => {
  jest.clearAllMocks()
  fakeRecords.clear()
  mockUpsertFailure.error = undefined
  mockFindWalletById.mockResolvedValue({
    id: WALLET,
    accountId: "account-1",
    currency: WalletCurrency.Usdt,
  })
  mockFindAccountById.mockResolvedValue({
    id: "account-1",
    kratosUserId: "user-1",
    displayCurrency: "USD",
    notificationSettings: {},
  })
  mockFindUserById.mockResolvedValue({
    id: "user-1",
    deviceTokens: ["device-token"],
    language: "en",
  })
  mockOnChainTxReceived.mockResolvedValue(true)
  mockOnChainTxReceivedPending.mockResolvedValue(true)
})

describe("IBEX on-chain webhook (ENG-925)", () => {
  it("keeps one pending record per IBEX transactionId and pushes once on redelivery", async () => {
    expect((await post(onchainBody("MEMPOOL"))).statusCode).toBe(200)
    expect((await post(onchainBody("MEMPOOL"))).statusCode).toBe(200)

    expect(fakeRecords.size).toBe(1)
    expect(openRecords()).toHaveLength(1)
    expect(openRecords()[0]).toMatchObject({
      walletId: WALLET,
      walletCurrency: WalletCurrency.Usdt,
      amount: 12.5,
      currencyId: 29,
      amountSat: 20_000,
      txid: TXID,
      address: "bc1qexampledestination",
      confirmations: 0,
      status: "MEMPOOL",
    })
    expect(mockOnChainTxReceivedPending).toHaveBeenCalledTimes(1)
    expect(mockOnChainTxReceived).not.toHaveBeenCalled()
  })

  it("walks MEMPOOL -> BLOCKCHAIN -> CONFIRMED: one incoming push, one received push, then no longer pending", async () => {
    await post(onchainBody("MEMPOOL"))
    const firstSeen = openRecords()[0].createdAt

    await post(onchainBody("BLOCKCHAIN"))
    expect(openRecords()).toHaveLength(1)
    expect(openRecords()[0]).toMatchObject({ status: "BLOCKCHAIN", confirmations: 1 })
    expect(openRecords()[0].createdAt).toBe(firstSeen)

    expect((await post(onchainBody("CONFIRMED"))).statusCode).toBe(200)
    expect(openRecords()).toHaveLength(0)

    // IBEX redelivers CONFIRMED, and a stale MEMPOOL retry arrives late.
    await post(onchainBody("CONFIRMED"))
    await post(onchainBody("MEMPOOL"))
    expect(openRecords()).toHaveLength(0)

    expect(mockOnChainTxReceivedPending).toHaveBeenCalledTimes(1)
    expect(mockOnChainTxReceived).toHaveBeenCalledTimes(1)
    expect(mockNotifyOpsEvent).toHaveBeenCalledTimes(1)
    expect(mockOnChainTxReceived.mock.calls[0][0]).toMatchObject({ txHash: TXID })
  })

  it("closes the pending receive on FAILED without a received push", async () => {
    await post(onchainBody("MEMPOOL"))
    expect((await post(onchainBody("FAILED"))).statusCode).toBe(200)

    expect(openRecords()).toHaveLength(0)
    expect(mockOnChainTxReceived).not.toHaveBeenCalled()
    expect(mockOnChainTxReceivedPending).toHaveBeenCalledTimes(1)
  })

  it("amounts a USDT wallet's push in USDT, as the Lightning receive push does", async () => {
    await post(onchainBody("MEMPOOL"))
    await post(onchainBody("CONFIRMED"))

    for (const mock of [mockOnChainTxReceivedPending, mockOnChainTxReceived]) {
      expect(mock.mock.calls[0][0].paymentAmount).toEqual({
        amount: 12_500_000n,
        currency: WalletCurrency.Usdt,
      })
    }
    expect(mockNotifyOpsEvent.mock.calls[0][0].amount).toEqual({
      value: 12.5,
      currency: WalletCurrency.Usdt,
    })
  })

  it("amounts a USD wallet's push in cents", async () => {
    mockFindWalletById.mockResolvedValueOnce({
      id: WALLET,
      accountId: "account-1",
      currency: WalletCurrency.Usd,
    })
    await post(onchainBody("MEMPOOL", { transactionId: "usd-tx" }))
    expect(mockOnChainTxReceivedPending.mock.calls[0][0].paymentAmount).toEqual({
      amount: 1250n,
      currency: WalletCurrency.Usd,
    })
    expect(fakeRecords.has("usd-tx")).toBe(true)
  })

  it("does not track a BTC wallet's receive but still pushes it in sats", async () => {
    mockFindWalletById.mockResolvedValue({
      id: WALLET,
      accountId: "account-1",
      currency: WalletCurrency.Btc,
    })
    await post(onchainBody("MEMPOOL"))
    await post(onchainBody("CONFIRMED"))

    expect(fakeRecords.size).toBe(0)
    expect(mockOnChainTxReceivedPending).toHaveBeenCalledTimes(1)
    expect(mockOnChainTxReceivedPending.mock.calls[0][0].paymentAmount).toEqual({
      amount: 20_000n,
      currency: WalletCurrency.Btc,
    })
    expect(mockOnChainTxReceived).toHaveBeenCalledTimes(1)
  })

  it("never keys a record on the nested ledger id: no transactionId means untracked", async () => {
    const body = onchainBody("MEMPOOL", { transactionId: undefined })
    ;(body.transaction as Record<string, unknown>).id = "ledger-id-1"

    expect((await post(body)).statusCode).toBe(200)
    expect(fakeRecords.size).toBe(0)
    expect(mockOnChainTxReceivedPending).toHaveBeenCalledTimes(1)
  })

  it("stores the nested ledger id beside the IBEX transactionId", async () => {
    const body = onchainBody("MEMPOOL")
    ;(body.transaction as Record<string, unknown>).id = "ledger-id-1"
    await post(body)
    expect(fakeRecords.get("ibex-onchain-tx-1")).toMatchObject({
      ibexLedgerTransactionId: "ledger-id-1",
    })
  })

  it("still answers 200 and pushes when the store fails", async () => {
    mockUpsertFailure.error = new Error("mongo down")

    expect((await post(onchainBody("CONFIRMED"))).statusCode).toBe(200)
    expect(mockOnChainTxReceived).toHaveBeenCalledTimes(1)
  })

  it("ignores an unknown status without storing or pushing", async () => {
    expect((await post(onchainBody("SOMETHING_NEW"))).statusCode).toBe(200)
    expect(fakeRecords.size).toBe(0)
    expect(mockOnChainTxReceived).not.toHaveBeenCalled()
    expect(mockOnChainTxReceivedPending).not.toHaveBeenCalled()
  })
})
