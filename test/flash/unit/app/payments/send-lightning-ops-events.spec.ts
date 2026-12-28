const mockFindWalletById = jest.fn()
const mockDecodeInvoice = jest.fn()

jest.mock("@services/alerts/ops-events", () => ({
  notifyOpsEvent: jest.fn().mockResolvedValue(undefined),
}))

jest.mock("@config", () => ({
  getCallbackServiceConfig: jest.fn(() => ({})),
}))

jest.mock("@services/tracing", () => ({
  addAttributesToCurrentSpan: jest.fn(),
  recordExceptionInCurrentSpan: jest.fn(),
}))

jest.mock("@services/lnd", () => ({
  LndService: jest.fn(() => ({})),
}))

jest.mock("@services/mongoose", () => ({
  LnPaymentsRepository: jest.fn(() => ({})),
  PaymentFlowStateRepository: jest.fn(() => ({})),
  WalletInvoicesRepository: jest.fn(() => ({})),
  WalletsRepository: jest.fn(() => ({
    findById: (...args: unknown[]) => mockFindWalletById(...args),
  })),
  UsersRepository: jest.fn(() => ({})),
  AccountsRepository: jest.fn(() => ({})),
}))

jest.mock("@services/dealer-price", () => ({
  DealerPriceService: jest.fn(() => ({})),
}))

jest.mock("@services/ledger", () => ({
  LedgerService: jest.fn(() => ({})),
}))

jest.mock("@services/ledger/facade", () => ({}))

jest.mock("@services/lock", () => ({
  LockService: jest.fn(() => ({})),
}))

// These tests never supply an idempotency key, so the send functions never touch
// the cache. Mock it to avoid transitively opening a real Redis connection via the
// ENG-530 idempotency helper imported by send-lightning.
jest.mock("@services/cache", () => ({
  RedisCacheService: jest.fn(() => ({
    get: jest.fn(async () => new Error("cache miss")),
    set: jest.fn(async () => undefined),
  })),
}))

jest.mock("@services/notifications", () => ({
  NotificationsService: jest.fn(() => ({})),
}))

jest.mock("@app/callback/notify-receive", () => ({
  notifyReceive: jest.fn(),
}))

jest.mock("@app/prices", () => ({
  getCurrentPriceAsDisplayPriceRatio: jest.fn(),
}))

jest.mock("@app/users/remove-device-tokens", () => ({
  removeDeviceTokens: jest.fn(),
}))

jest.mock("@app/wallets", () => ({
  validateIsBtcWallet: jest.fn(),
  validateIsUsdWallet: jest.fn(),
}))

jest.mock("@app/payments/helpers", () => ({
  addContactsAfterSend: jest.fn(),
  checkIntraledgerLimits: jest.fn(),
  checkTradeIntraAccountLimits: jest.fn(),
  checkWithdrawalLimits: jest.fn(),
  constructPaymentFlowBuilder: jest.fn(),
  getPriceRatioForLimits: jest.fn(),
}))

jest.mock("@app/payments/reimburse-fee", () => ({
  reimburseFee: jest.fn(),
}))

jest.mock("@domain/bitcoin/lightning", () => {
  const actual = jest.requireActual("@domain/bitcoin/lightning")
  return {
    ...actual,
    decodeInvoice: (...args: unknown[]) => mockDecodeInvoice(...args),
  }
})

import {
  payInvoiceByWalletId,
  payNoAmountInvoiceByWalletIdForBtcWallet,
  payNoAmountInvoiceByWalletIdForUsdWallet,
} from "@app/payments/send-lightning"
import { PaymentSendStatus } from "@domain/bitcoin/lightning"
import {
  AlreadyPaidError,
  MismatchedCurrencyForWalletError,
  WithdrawalLimitsExceededError,
} from "@domain/errors"
import { validateIsBtcWallet } from "@app/wallets"
import { notifyOpsEvent } from "@services/alerts/ops-events"

const decodedInvoice = (amountMsat: bigint) => ({
  destination: "dest-pubkey",
  paymentHash: "a".repeat(64),
  description: "test invoice",
  expiresAt: new Date(Date.now() + 600_000),
  paymentAmount: amountMsat > 0n ? { amount: amountMsat, currency: "BTC" } : undefined,
})

const senderWalletId = "11111111-1111-4111-8111-111111111111" as WalletId
const invalidWalletId = "not-a-wallet-id" as WalletId
const senderAccount = {
  id: "64df1a2b3c4d5e6f78901234",
  displayCurrency: "USD",
} as unknown as Account

describe("ops events — payInvoiceByWalletId", () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockDecodeInvoice.mockReturnValue(decodedInvoice(1000n))
  })

  it("notifies a succeeded transfer event on a non-error outcome", async () => {
    // AlreadyPaid resolves to PaymentSendStatus.AlreadyPaid — a successful outcome
    mockFindWalletById.mockResolvedValue(new AlreadyPaidError())

    const result = await payInvoiceByWalletId({
      uncheckedPaymentRequest: "lnbc1...",
      memo: null,
      senderWalletId,
      senderAccount,
      // ENG-573: required on the arg type so no send path can omit the guard.
      // This case is about the ops feed, not the guard — allow it through.
      authorize: async () => true,
    })

    expect(result).toBe(PaymentSendStatus.AlreadyPaid)
    expect(notifyOpsEvent).toHaveBeenCalledTimes(1)
    expect(notifyOpsEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        flow: "transfer",
        phase: "succeeded",
        status: "success",
        accountId: senderAccount.id,
        meta: { senderWalletId },
      }),
    )
  })

  it("notifies a succeeded transfer with display amount for a USD no-amount send", async () => {
    mockDecodeInvoice.mockReturnValue(decodedInvoice(0n))
    mockFindWalletById.mockResolvedValue(new AlreadyPaidError())

    const result = await payNoAmountInvoiceByWalletIdForUsdWallet({
      uncheckedPaymentRequest: "lnbc1...",
      amount: 15000,
      memo: null,
      senderWalletId,
      senderAccount,
      // ENG-573: required on the arg type so no send path can omit the guard.
      // This case is about the ops feed, not the guard — allow it through.
      authorize: async () => true,
    })

    expect(result).toBe(PaymentSendStatus.AlreadyPaid)
    expect(notifyOpsEvent).toHaveBeenCalledTimes(1)
    expect(notifyOpsEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        flow: "transfer",
        phase: "succeeded",
        status: "success",
        accountId: senderAccount.id,
        // display units, not cents: 15000 cents -> $150.00
        amount: { value: "150.00", currency: "USD" },
        meta: { senderWalletId },
      }),
    )
  })

  it("notifies a failed transfer with sats amount for a BTC no-amount send", async () => {
    ;(validateIsBtcWallet as jest.Mock).mockResolvedValue(
      new MismatchedCurrencyForWalletError(),
    )

    const result = await payNoAmountInvoiceByWalletIdForBtcWallet({
      uncheckedPaymentRequest: "lnbc1...",
      amount: 2100,
      memo: null,
      senderWalletId,
      senderAccount,
      // ENG-573: required on the arg type so no send path can omit the guard.
      // This case is about the ops feed, not the guard — allow it through.
      authorize: async () => true,
    })

    expect(result).toBeInstanceOf(MismatchedCurrencyForWalletError)
    expect(notifyOpsEvent).toHaveBeenCalledTimes(1)
    expect(notifyOpsEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        flow: "transfer",
        phase: "failed",
        status: "failed",
        error: "MismatchedCurrencyForWalletError",
        amount: { value: "2100", currency: "sats" },
        meta: { senderWalletId, reason: "error-return" },
      }),
    )
  })

  // ENG-573 round 2: the guard is threaded into withPaymentIdempotency as its
  // `authorize` hook rather than awaited in the resolver ahead of it, so a
  // replayed idempotency key never spends attempt budget nor gets re-priced.
  it("returns the guard's rejection without validating, sending, or posting an ops event", async () => {
    const rejection = new WithdrawalLimitsExceededError(
      "Cannot transfer more than $125.00 in 24 hours",
    )

    const result = await payNoAmountInvoiceByWalletIdForBtcWallet({
      uncheckedPaymentRequest: "lnbc1...",
      amount: 2100,
      memo: null,
      senderWalletId,
      senderAccount,
      authorize: async () => rejection,
    })

    expect(result).toBe(rejection)
    expect(validateIsBtcWallet).not.toHaveBeenCalled()
    // The send never executed, so there is nothing for the feed to report.
    expect(notifyOpsEvent).not.toHaveBeenCalled()
  })

  // Round 4: the same, on the amount-bearing rail. `payInvoiceByWalletId` wired
  // `withPaymentIdempotency` with no `authorize` at all, so the hook the arg
  // type now demands went nowhere — the rail `lnInvoicePaymentSend` is a
  // `Todo: reintroduce` block away from calling again, at which point that
  // resolver's inline guard is deleted and nothing replaces it. Rejecting here
  // proves the hook is threaded, not merely accepted.
  it("returns the guard's rejection from payInvoiceByWalletId without sending", async () => {
    const rejection = new WithdrawalLimitsExceededError(
      "Cannot transfer more than $125.00 in 24 hours",
    )

    const result = await payInvoiceByWalletId({
      uncheckedPaymentRequest: "lnbc1...",
      memo: null,
      senderWalletId,
      senderAccount,
      authorize: async () => rejection,
    })

    expect(result).toBe(rejection)
    // `executePayInvoiceByWalletId` resolves the sender wallet first thing; it
    // never ran.
    expect(mockFindWalletById).not.toHaveBeenCalled()
    expect(notifyOpsEvent).not.toHaveBeenCalled()
  })

  it("notifies a failed transfer event with the error name on error return", async () => {
    const result = await payInvoiceByWalletId({
      uncheckedPaymentRequest: "lnbc1...",
      memo: null,
      senderWalletId: invalidWalletId,
      senderAccount,
      // ENG-573: required on the arg type so no send path can omit the guard.
      // This case is about the ops feed, not the guard — allow it through.
      authorize: async () => true,
    })

    expect(result).toBeInstanceOf(Error)
    expect(notifyOpsEvent).toHaveBeenCalledTimes(1)
    expect(notifyOpsEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        flow: "transfer",
        phase: "failed",
        status: "failed",
        accountId: senderAccount.id,
        error: (result as Error).constructor.name,
        meta: { senderWalletId: invalidWalletId, reason: "error-return" },
      }),
    )
  })
})
