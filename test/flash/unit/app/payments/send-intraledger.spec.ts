const mockAddInvoice = jest.fn()
const mockPayInvoice = jest.fn()
const mockFindWalletById = jest.fn()
const mockFindAccountById = jest.fn()
const mockRecordInternalTransferInvoice = jest.fn()
const mockRecordVerifiedFlashTransfer = jest.fn()

// In-memory backing stores for the ENG-530 idempotency helper (see the
// "intraledger idempotency" describe block below). Keyed on the scoped cache/lock
// key so different (wallet, key) pairs stay independent.
const mockCacheStore = new Map<string, unknown>()
const mockHeldLocks = new Set<string>()

jest.mock("@config", () => ({
  getCallbackServiceConfig: jest.fn(() => ({})),
  getValuesToSkipProbe: jest.fn(() => []),
}))

jest.mock("@services/tracing", () => ({
  addAttributesToCurrentSpan: jest.fn(),
  addEventToCurrentSpan: jest.fn(),
  recordExceptionInCurrentSpan: jest.fn(),
}))

jest.mock("@services/alerts/ops-events", () => ({
  notifyOpsEvent: jest.fn().mockResolvedValue(undefined),
}))

jest.mock("@app/prices", () => ({
  btcFromUsdMidPriceFn: jest.fn(),
  getCurrentPriceAsDisplayPriceRatio: jest.fn(),
  usdFromBtcMidPriceFn: jest.fn(),
}))

jest.mock("@app/wallets", () => {
  const { MismatchedCurrencyForWalletError } = jest.requireActual("@domain/errors")
  const { WalletCurrency } = jest.requireActual("@domain/shared")

  const validateIsBtcWallet = jest.fn(async () => true)
  const validateIsUsdWallet = jest.fn(async (walletId, args) => {
    const wallet = await mockFindWalletById(walletId)
    if (wallet instanceof Error) return wallet

    if (
      wallet.currency === WalletCurrency.Usd ||
      (args?.includeUsdt === true && wallet.currency === WalletCurrency.Usdt)
    ) {
      return true
    }

    return new MismatchedCurrencyForWalletError()
  })

  return { validateIsBtcWallet, validateIsUsdWallet }
})

jest.mock("@services/ibex/client", () => ({
  __esModule: true,
  default: {
    addInvoice: (...args: unknown[]) => mockAddInvoice(...args),
    payInvoice: (...args: unknown[]) => mockPayInvoice(...args),
  },
}))

jest.mock("@services/mongoose", () => ({
  AccountsRepository: jest.fn(() => ({
    findById: (...args: unknown[]) => mockFindAccountById(...args),
  })),
  WalletsRepository: jest.fn(() => ({
    findById: (...args: unknown[]) => mockFindWalletById(...args),
  })),
  UsersRepository: jest.fn(),
}))

// ENG-653: the internal-transfer marker written before every intraledger pay.
jest.mock("@services/mongoose/internal-transfer-invoices", () => ({
  recordInternalTransferInvoice: (...args: unknown[]) =>
    mockRecordInternalTransferInvoice(...args),
}))

// flashCounterpartyUsername: the durable proof written after a reported success.
jest.mock("@services/mongoose/verified-flash-transfers", () => ({
  recordVerifiedFlashTransfer: (...args: unknown[]) =>
    mockRecordVerifiedFlashTransfer(...args),
}))

jest.mock("@services/dealer-price", () => ({
  DealerPriceService: jest.fn(() => ({})),
}))

jest.mock("@services/lock", () => {
  const { ResourceAttemptsLockServiceError } = jest.requireActual("@domain/lock")
  return {
    LockService: jest.fn(() => ({
      // Models a redlock `.using` lock: if the scoped key is already held, fail
      // (busy) without running the callback; otherwise run under the lock and
      // release afterwards.
      lockPaymentIdempotencyKey: async (
        key: string,
        asyncFn: (signal: unknown) => Promise<unknown>,
      ) => {
        if (mockHeldLocks.has(key)) return new ResourceAttemptsLockServiceError()
        mockHeldLocks.add(key)
        try {
          return await asyncFn({ aborted: false })
        } finally {
          mockHeldLocks.delete(key)
        }
      },
    })),
  }
})

jest.mock("@services/cache", () => ({
  RedisCacheService: jest.fn(() => ({
    get: async ({ key }: { key: string }) =>
      mockCacheStore.has(key) ? mockCacheStore.get(key) : new Error("cache miss"),
    set: async ({ key, value }: { key: string; value: unknown }) => {
      mockCacheStore.set(key, value)
      return value
    },
  })),
}))

jest.mock("@services/ledger", () => ({
  LedgerService: jest.fn(() => ({})),
}))

jest.mock("@services/ledger/facade", () => ({}))

jest.mock("@services/notifications", () => ({
  NotificationsService: jest.fn(() => ({})),
}))

jest.mock("@services/svix", () => ({
  CallbackService: jest.fn(() => ({})),
}))

jest.mock("@app/payments/helpers", () => ({
  addContactsAfterSend: jest.fn(),
  checkIntraledgerLimits: jest.fn(async () => true),
  checkTradeIntraAccountLimits: jest.fn(async () => true),
  getPriceRatioForLimits: jest.fn(async () => ({})),
}))

import { intraledgerPaymentSendWalletIdForUsdWallet } from "@app/payments/send-intraledger"
import { InvalidWalletForAccountError } from "@domain/accounts/errors"
import {
  IdempotencyKeyReuseError,
  IntraledgerLimitsExceededError,
  MismatchedCurrencyForWalletError,
  SelfPaymentError,
} from "@domain/errors"
import { InternalTransferMarkerError } from "@domain/payment-splits/errors"
import { USDAmount, USDTAmount, WalletCurrency } from "@domain/shared"
import { notifyOpsEvent } from "@services/alerts/ops-events"
import { addEventToCurrentSpan, recordExceptionInCurrentSpan } from "@services/tracing"

// ENG-573: `authorize` is required on the arg type precisely so that no send
// path can ship without the guard. These cases exercise the intraledger rail,
// not the guard, so they hand it an explicit allow-through; the guard's own
// behaviour lives in test/flash/unit/app/payments/authorize-send.spec.ts.
const allowSend: SendGuardHook = async () => true

const senderUsdWalletId = "11111111-1111-4111-8111-111111111111" as WalletId
const senderUsdtWalletId = "22222222-2222-4222-8222-222222222222" as WalletId
const recipientUsdWalletId = "33333333-3333-4333-8333-333333333333" as WalletId
const recipientUsdtWalletId = "44444444-4444-4444-8444-444444444444" as WalletId

// IBEX returns the recipient invoice's payment hash alongside the bolt11. The
// fixture bolt11 is not decodable, so the marker falls back to this hash.
const RECIPIENT_HASH = "ab".repeat(32)
const ibexAddInvoiceResponse = {
  invoice: { bolt11: "lnbc1recipient", hash: RECIPIENT_HASH },
}

beforeEach(() => {
  mockRecordInternalTransferInvoice.mockResolvedValue(true)
})

const activeAccount = (id: string) =>
  ({
    id,
    status: "active",
    level: 1,
  }) as unknown as Account

const wallet = ({
  id,
  accountId,
  currency,
}: {
  id: string
  accountId: string
  currency: string
}) =>
  ({
    id,
    accountId,
    currency,
  }) as unknown as Wallet

// A payInvoiceV2 response shaped the way IBEX actually returns one: the status
// is reported at the payment level as well as at the top level (see
// test/flash/mocks/ibex/pay-invoice.ts). Intraledger used to read the top-level
// field alone, which is why a payment-level-only status went unseen.
const ibexPayResponse = (statusId: number) => ({
  status: statusId,
  transaction: {
    id: "dfeec8bd-b4e7-46f1-aa4a-cf4e4569df02",
    accountId: "37fe77d13",
    payment: {
      hash: "19b7ff42e048d147",
      statusId,
      status: { id: statusId },
    },
  },
})

describe("intraledgerPaymentSendWalletIdForUsdWallet", () => {
  beforeEach(() => {
    jest.clearAllMocks()

    mockFindAccountById.mockImplementation(async (accountId: AccountId) =>
      activeAccount(accountId as string),
    )
    mockAddInvoice.mockResolvedValue(ibexAddInvoiceResponse)
    mockPayInvoice.mockResolvedValue(ibexPayResponse(2))
  })

  it("refuses a wallet that pays itself before anything reaches IBEX", async () => {
    mockFindWalletById.mockResolvedValue(
      wallet({
        id: senderUsdtWalletId,
        accountId: "sender-account",
        currency: WalletCurrency.Usdt,
      }),
    )

    const result = await intraledgerPaymentSendWalletIdForUsdWallet({
      senderWalletId: senderUsdtWalletId,
      recipientWalletId: senderUsdtWalletId,
      amount: 100,
      memo: null,
      payer: { accountId: "sender-account" as AccountId },
      authorize: allowSend,
    })

    expect(result).toBeInstanceOf(SelfPaymentError)
    expect(mockAddInvoice).not.toHaveBeenCalled()
    expect(mockRecordInternalTransferInvoice).not.toHaveBeenCalled()
    expect(mockPayInvoice).not.toHaveBeenCalled()
  })

  it("keeps USD to USD using cent amount semantics", async () => {
    mockFindWalletById.mockImplementation(async (walletId: WalletId) => {
      if (walletId === senderUsdWalletId) {
        return wallet({
          id: senderUsdWalletId,
          accountId: "sender-account",
          currency: WalletCurrency.Usd,
        })
      }
      return wallet({
        id: recipientUsdWalletId,
        accountId: "recipient-account",
        currency: WalletCurrency.Usd,
      })
    })

    const result = await intraledgerPaymentSendWalletIdForUsdWallet({
      senderWalletId: senderUsdWalletId,
      recipientWalletId: recipientUsdWalletId,
      amount: 19446,
      memo: "USD intraledger",
      payer: { system: "system-credit" as const },
      authorize: allowSend,
    })

    expect(result).toEqual({ value: "success" })
    expect(mockAddInvoice).toHaveBeenCalledWith({
      accountId: recipientUsdWalletId,
      amount: expect.any(USDAmount),
      memo: "USD intraledger",
    })
    expect(mockAddInvoice.mock.calls[0][0].amount.asCents()).toBe("19446")
    expect(mockAddInvoice.mock.calls[0][0].amount.toIbex()).toBe(194.46)
    expect(mockPayInvoice).toHaveBeenCalledWith({
      accountId: senderUsdWalletId,
      invoice: "lnbc1recipient",
    })
  })

  it("sends USDT to USDT using USD-cent amount semantics", async () => {
    mockFindWalletById.mockImplementation(async (walletId: WalletId) => {
      if (walletId === senderUsdtWalletId) {
        return wallet({
          id: senderUsdtWalletId,
          accountId: "sender-account",
          currency: WalletCurrency.Usdt,
        })
      }
      return wallet({
        id: recipientUsdtWalletId,
        accountId: "recipient-account",
        currency: WalletCurrency.Usdt,
      })
    })

    const result = await intraledgerPaymentSendWalletIdForUsdWallet({
      senderWalletId: senderUsdtWalletId,
      recipientWalletId: recipientUsdtWalletId,
      amount: 19446,
      memo: "USDT intraledger",
      payer: { system: "system-credit" as const },
      authorize: allowSend,
    })

    expect(result).toEqual({ value: "success" })
    expect(mockAddInvoice).toHaveBeenCalledWith({
      accountId: recipientUsdtWalletId,
      amount: expect.any(USDTAmount),
      memo: "USDT intraledger",
    })
    expect(mockAddInvoice.mock.calls[0][0].amount.asSmallestUnits()).toBe("194460000")
    expect(mockAddInvoice.mock.calls[0][0].amount.toIbex()).toBe(194.46)
    expect(mockPayInvoice).toHaveBeenCalledWith({
      accountId: senderUsdtWalletId,
      invoice: "lnbc1recipient",
    })
  })

  it("rejects USD to USDT as a mixed-currency intraledger payment", async () => {
    mockFindWalletById.mockImplementation(async (walletId: WalletId) => {
      if (walletId === senderUsdWalletId) {
        return wallet({
          id: senderUsdWalletId,
          accountId: "sender-account",
          currency: WalletCurrency.Usd,
        })
      }
      return wallet({
        id: recipientUsdtWalletId,
        accountId: "recipient-account",
        currency: WalletCurrency.Usdt,
      })
    })

    const result = await intraledgerPaymentSendWalletIdForUsdWallet({
      senderWalletId: senderUsdWalletId,
      recipientWalletId: recipientUsdtWalletId,
      amount: 100,
      memo: "mixed currency",
      payer: { system: "system-credit" as const },
      authorize: allowSend,
    })

    expect(result).toBeInstanceOf(MismatchedCurrencyForWalletError)
    expect(mockAddInvoice).not.toHaveBeenCalled()
    expect(mockPayInvoice).not.toHaveBeenCalled()
  })

  it("rejects USDT to USD as a mixed-currency intraledger payment", async () => {
    mockFindWalletById.mockImplementation(async (walletId: WalletId) => {
      if (walletId === senderUsdtWalletId) {
        return wallet({
          id: senderUsdtWalletId,
          accountId: "sender-account",
          currency: WalletCurrency.Usdt,
        })
      }
      return wallet({
        id: recipientUsdWalletId,
        accountId: "recipient-account",
        currency: WalletCurrency.Usd,
      })
    })

    const result = await intraledgerPaymentSendWalletIdForUsdWallet({
      senderWalletId: senderUsdtWalletId,
      recipientWalletId: recipientUsdWalletId,
      amount: 100,
      memo: "mixed currency",
      payer: { system: "system-credit" as const },
      authorize: allowSend,
    })

    expect(result).toBeInstanceOf(MismatchedCurrencyForWalletError)
    expect(mockAddInvoice).not.toHaveBeenCalled()
    expect(mockPayInvoice).not.toHaveBeenCalled()
  })
})

describe("intraledger IBEX status reading", () => {
  // Intraledger consumes the same payInvoiceV2 response as the LN send
  // resolvers, and used to read the top-level `status` alone — a fourth private
  // dialect of the switch this module now shares.
  beforeEach(() => {
    jest.clearAllMocks()

    mockFindAccountById.mockImplementation(async (accountId: AccountId) =>
      activeAccount(accountId as string),
    )
    mockAddInvoice.mockResolvedValue(ibexAddInvoiceResponse)
    mockFindWalletById.mockImplementation(async (walletId: WalletId) =>
      wallet({
        id: walletId,
        accountId:
          walletId === senderUsdWalletId ? "sender-account" : "recipient-account",
        currency: WalletCurrency.Usd,
      }),
    )
  })

  const sendArgs = {
    senderWalletId: senderUsdWalletId,
    recipientWalletId: recipientUsdWalletId,
    amount: 100,
    memo: "status reading",
    payer: { system: "system-credit" as const },
    authorize: allowSend,
  }

  it("pays nothing when the payer does not own the sender wallet", async () => {
    const result = await intraledgerPaymentSendWalletIdForUsdWallet({
      ...sendArgs,
      payer: { accountId: "someone-else" as AccountId },
    })

    expect(result).toBeInstanceOf(InvalidWalletForAccountError)
    expect(mockAddInvoice).not.toHaveBeenCalled()
    expect(mockPayInvoice).not.toHaveBeenCalled()
  })

  it("settles on a payment-level SUCCEEDED even when the top-level status is 0", async () => {
    // The exact shape that used to return UnexpectedIbexResponse("Invoice
    // already paid") for a payment that settled: IBEX populated
    // transaction.payment.status.id = 2 and left the top-level status at 0
    // (0 is UNKNOWN in IBEX's table, never "already paid").
    mockPayInvoice.mockResolvedValue({
      status: 0,
      transaction: { payment: { statusId: 0, status: { id: 2 } } },
    })

    const result = await intraledgerPaymentSendWalletIdForUsdWallet(sendArgs)

    expect(result).toEqual({ value: "success" })
  })

  it("reports a payment-level FAILED even when the top-level status is 0", async () => {
    mockPayInvoice.mockResolvedValue({
      status: 0,
      transaction: { payment: { statusId: 3 } },
    })

    const result = await intraledgerPaymentSendWalletIdForUsdWallet(sendArgs)

    expect(result).toEqual({ value: "failed" })
  })

  it("reports an unreadable response as pending instead of erroring or inventing a settlement", async () => {
    // CONTRACT CHANGE, pinned here deliberately: this case previously returned
    // an UnexpectedIbexResponse, which intraledger-usd-payment-send maps to
    // `{ status: "failed" }`. It now reports pending — an error return is left
    // uncached by withPaymentIdempotency, so a same-key retry could re-execute
    // the one send whose outcome we do not know. Until flash-mobile#699 lands,
    // the shipped client renders PENDING as a completed conversion, so this
    // rail is fail-open on this one case; see the PR body and the doc block on
    // paymentSendStatusOrPending.
    mockPayInvoice.mockResolvedValue({ status: 0, transaction: { payment: {} } })

    const result = await intraledgerPaymentSendWalletIdForUsdWallet(sendArgs)

    expect(result).toEqual({ value: "pending" })
    expect(result).not.toBeInstanceOf(Error)
  })

  it("does not report a bare top-level FAILED as a failed send", async () => {
    // The mirror of "never invent a settled send": a fabricated "failed" sends
    // the user back to retry with a fresh idempotency key against a send IBEX
    // may in fact have made. A top-level 3 counts only when IBEX also names a
    // failure code.
    mockPayInvoice.mockResolvedValue({ status: 3, transaction: { payment: {} } })

    expect(await intraledgerPaymentSendWalletIdForUsdWallet(sendArgs)).toEqual({
      value: "pending",
    })

    mockPayInvoice.mockResolvedValue({
      status: 3,
      failureReason: 2,
      transaction: { payment: {} },
    })

    expect(await intraledgerPaymentSendWalletIdForUsdWallet(sendArgs)).toEqual({
      value: "failed",
    })
  })

  it("does not settle on a top-level SUCCEEDED with no payment-level corroboration", async () => {
    mockPayInvoice.mockResolvedValue({ status: 2, transaction: { payment: {} } })

    const result = await intraledgerPaymentSendWalletIdForUsdWallet(sendArgs)

    expect(result).toEqual({ value: "pending" })
  })

  describe("span volume on the flash-to-flash rail", () => {
    // recordExceptionInCurrentSpan sets the span status to ERROR
    // unconditionally (services/tracing.ts) — ErrorLevel only picks which
    // `error.*` attributes win. So if this rail's ordinary response shape were
    // routed through it, every intraledger send would emit a red span and any
    // trigger keyed on span status rather than the error.level attribute would
    // fire on 100% of the rail. Only a response that CLAIMS a terminal outcome
    // we refuse to honour earns that.
    it("stays green when IBEX reported nothing at all", async () => {
      mockPayInvoice.mockResolvedValue({ status: 0, transaction: { payment: {} } })

      await intraledgerPaymentSendWalletIdForUsdWallet(sendArgs)

      expect(recordExceptionInCurrentSpan).not.toHaveBeenCalled()
      expect(addEventToCurrentSpan).toHaveBeenCalledTimes(1)
      expect((addEventToCurrentSpan as jest.Mock).mock.calls[0][0]).toBe(
        "ibex.payment.unconfirmed",
      )
    })

    it("goes red when IBEX claimed a terminal outcome we refused to honour", async () => {
      mockPayInvoice.mockResolvedValue({ status: 2, transaction: { payment: {} } })

      await intraledgerPaymentSendWalletIdForUsdWallet(sendArgs)

      expect(addEventToCurrentSpan).not.toHaveBeenCalled()
      expect(recordExceptionInCurrentSpan).toHaveBeenCalledTimes(1)
      expect(
        (recordExceptionInCurrentSpan as jest.Mock).mock.calls[0][0].attributes[
          "ibex.payment.uncorroborated_outcome"
        ],
      ).toBe("SUCCEEDED")
    })
  })
})

describe("intraledger send ops events", () => {
  beforeEach(() => {
    jest.clearAllMocks()

    mockFindAccountById.mockImplementation(async (accountId: AccountId) =>
      activeAccount(accountId as string),
    )
    mockAddInvoice.mockResolvedValue(ibexAddInvoiceResponse)
    mockPayInvoice.mockResolvedValue(ibexPayResponse(2))
    mockFindWalletById.mockImplementation(async (walletId: WalletId) =>
      wallet({
        id: walletId,
        accountId:
          walletId === senderUsdWalletId ? "sender-account" : "recipient-account",
        currency: WalletCurrency.Usd,
      }),
    )
  })

  const sendArgs = {
    senderWalletId: senderUsdWalletId,
    recipientWalletId: recipientUsdWalletId,
    amount: 100,
    memo: "ops event test",
    payer: { system: "system-credit" as const },
    authorize: allowSend,
  }

  it("notifies a succeeded transfer event with display amount on success", async () => {
    const result = await intraledgerPaymentSendWalletIdForUsdWallet(sendArgs)

    expect(result).toEqual({ value: "success" })
    expect(notifyOpsEvent).toHaveBeenCalledTimes(1)
    expect(notifyOpsEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        flow: "transfer",
        phase: "succeeded",
        status: "success",
        // display units, not cents: 100 cents -> $1.00
        amount: { value: "1.00", currency: "USD" },
        meta: {
          senderWalletId: senderUsdWalletId,
          recipientWalletId: recipientUsdWalletId,
        },
      }),
    )
  })

  it("notifies a failed transfer event with the error name on error return", async () => {
    mockFindWalletById.mockImplementation(async (walletId: WalletId) =>
      wallet({
        id: walletId,
        accountId:
          walletId === senderUsdWalletId ? "sender-account" : "recipient-account",
        currency:
          walletId === senderUsdWalletId ? WalletCurrency.Usd : WalletCurrency.Usdt,
      }),
    )

    const result = await intraledgerPaymentSendWalletIdForUsdWallet(sendArgs)

    expect(result).toBeInstanceOf(MismatchedCurrencyForWalletError)
    expect(notifyOpsEvent).toHaveBeenCalledTimes(1)
    expect(notifyOpsEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        flow: "transfer",
        phase: "failed",
        status: "failed",
        error: "MismatchedCurrencyForWalletError",
        meta: expect.objectContaining({ reason: "error-return" }),
      }),
    )
  })

  it("notifies a failed transfer event when the sender wallet fails wrapper validation", async () => {
    mockFindWalletById.mockImplementation(async (walletId: WalletId) =>
      wallet({
        id: walletId,
        accountId:
          walletId === senderUsdWalletId ? "sender-account" : "recipient-account",
        currency: WalletCurrency.Btc,
      }),
    )

    const result = await intraledgerPaymentSendWalletIdForUsdWallet(sendArgs)

    expect(result).toBeInstanceOf(MismatchedCurrencyForWalletError)
    expect(mockAddInvoice).not.toHaveBeenCalled()
    expect(notifyOpsEvent).toHaveBeenCalledTimes(1)
    expect(notifyOpsEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        flow: "transfer",
        phase: "failed",
        status: "failed",
        error: "MismatchedCurrencyForWalletError",
        amount: { value: "1.00", currency: "USD" },
        meta: expect.objectContaining({ reason: "error-return" }),
      }),
    )
  })

  it("distinguishes an Ibex status failure from an error return", async () => {
    mockPayInvoice.mockResolvedValue(ibexPayResponse(3))

    await intraledgerPaymentSendWalletIdForUsdWallet(sendArgs)

    expect(notifyOpsEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        flow: "transfer",
        phase: "failed",
        status: "failed",
        meta: expect.objectContaining({ reason: "status-failure" }),
      }),
    )
    expect((notifyOpsEvent as jest.Mock).mock.calls[0][0].error).toBeUndefined()
  })

  it("notifies a pending transfer event when Ibex reports pending", async () => {
    mockPayInvoice.mockResolvedValue(ibexPayResponse(1))

    await intraledgerPaymentSendWalletIdForUsdWallet(sendArgs)

    expect(notifyOpsEvent).toHaveBeenCalledWith(
      expect.objectContaining({ flow: "transfer", phase: "pending", status: "pending" }),
    )
  })
})

describe("intraledger idempotency (ENG-530)", () => {
  // The incident: a $140 USDT intraledger send fired twice ~1.5s apart and both
  // executed. These tests prove that a client-supplied idempotency key makes the
  // underlying IBEX send run at most once.
  const sendArgs = {
    senderWalletId: senderUsdWalletId,
    recipientWalletId: recipientUsdWalletId,
    amount: 14000,
    memo: "idempotency test",
    payer: { system: "system-credit" as const },
    authorize: allowSend,
  }

  beforeEach(() => {
    jest.clearAllMocks()
    mockCacheStore.clear()
    mockHeldLocks.clear()

    mockFindAccountById.mockImplementation(async (accountId: AccountId) =>
      activeAccount(accountId as string),
    )
    mockAddInvoice.mockResolvedValue(ibexAddInvoiceResponse)
    mockPayInvoice.mockResolvedValue(ibexPayResponse(2))
    mockFindWalletById.mockImplementation(async (walletId: WalletId) => {
      const isUsdt = walletId === senderUsdtWalletId || walletId === recipientUsdtWalletId
      const isSender = walletId === senderUsdWalletId || walletId === senderUsdtWalletId
      return wallet({
        id: walletId,
        accountId: isSender ? "sender-account" : "recipient-account",
        currency: isUsdt ? WalletCurrency.Usdt : WalletCurrency.Usd,
      })
    })
  })

  it("executes once and replays the cached result on a repeated send with the same key", async () => {
    const first = await intraledgerPaymentSendWalletIdForUsdWallet({
      ...sendArgs,
      idempotencyKey: "dup-key",
    })
    const second = await intraledgerPaymentSendWalletIdForUsdWallet({
      ...sendArgs,
      idempotencyKey: "dup-key",
    })

    expect(first).toEqual({ value: "success" })
    expect(second).toEqual({ value: "success" })
    // The underlying IBEX send ran exactly once (no second invoice, no double-pay).
    expect(mockAddInvoice).toHaveBeenCalledTimes(1)
    expect(mockPayInvoice).toHaveBeenCalledTimes(1)
    // And the ops event fired exactly once — no duplicate on the cached replay.
    expect(notifyOpsEvent).toHaveBeenCalledTimes(1)
  })

  it("executes once for a concurrent double-fire with the same key", async () => {
    // Hold the IBEX pay open so the first send is still in flight (lock held) when
    // the second fire arrives — the exact race from the incident.
    let releasePay: (v: unknown) => void = () => undefined
    const payReached = new Promise<void>((resolve) => {
      mockPayInvoice.mockImplementation(() => {
        resolve()
        return new Promise((res) => {
          releasePay = res
        })
      })
    })

    const firstPromise = intraledgerPaymentSendWalletIdForUsdWallet({
      ...sendArgs,
      idempotencyKey: "race-key",
    })
    await payReached // first send is mid-flight, holding the lock

    const second = await intraledgerPaymentSendWalletIdForUsdWallet({
      ...sendArgs,
      idempotencyKey: "race-key",
    })

    // The concurrent request was rejected as busy — it did NOT execute a second send.
    expect(second).toBeInstanceOf(Error)
    expect(mockAddInvoice).toHaveBeenCalledTimes(1)

    releasePay(ibexPayResponse(2))
    const first = await firstPromise

    expect(first).toEqual({ value: "success" })
    expect(mockAddInvoice).toHaveBeenCalledTimes(1)
    expect(mockPayInvoice).toHaveBeenCalledTimes(1)
  })

  it("executes separately for different keys", async () => {
    await intraledgerPaymentSendWalletIdForUsdWallet({
      ...sendArgs,
      idempotencyKey: "key-a",
    })
    await intraledgerPaymentSendWalletIdForUsdWallet({
      ...sendArgs,
      idempotencyKey: "key-b",
    })

    expect(mockAddInvoice).toHaveBeenCalledTimes(2)
    expect(notifyOpsEvent).toHaveBeenCalledTimes(2)
  })

  it("executes every time when no key is supplied (backwards-compatible)", async () => {
    await intraledgerPaymentSendWalletIdForUsdWallet(sendArgs)
    await intraledgerPaymentSendWalletIdForUsdWallet(sendArgs)

    // No key => no dedupe, no cache writes.
    expect(mockAddInvoice).toHaveBeenCalledTimes(2)
    expect(mockCacheStore.size).toBe(0)
  })

  it("does not collide across sender wallets that reuse the same key", async () => {
    await intraledgerPaymentSendWalletIdForUsdWallet({
      senderWalletId: senderUsdWalletId,
      recipientWalletId: recipientUsdWalletId,
      amount: 100,
      memo: null,
      idempotencyKey: "shared",
      payer: { system: "system-credit" as const },
      authorize: allowSend,
    })
    await intraledgerPaymentSendWalletIdForUsdWallet({
      senderWalletId: senderUsdtWalletId,
      recipientWalletId: recipientUsdtWalletId,
      amount: 100,
      memo: null,
      idempotencyKey: "shared",
      payer: { system: "system-credit" as const },
      authorize: allowSend,
    })

    // Different sender wallet => different scope => both execute.
    expect(mockAddInvoice).toHaveBeenCalledTimes(2)
  })

  // ENG-573 round 2. The guard used to be awaited in the resolver, AHEAD of
  // this wrapper. A client whose $140 send timed out and retried therefore spent
  // a burst point on every retry before ever reaching the replay: past 10/min it
  // got `{status:"failed"}` + "Too many payment attempts" for a payment that had
  // already settled, and a client that reads "failed" as "retry with a fresh
  // key" then double-pays — the exact ENG-530 class this wrapper exists to
  // prevent. Threaded through as `authorize`, the guard runs only on the path
  // that actually pays.
  it("does not re-run the guard on a replayed idempotency key", async () => {
    const authorize = jest.fn().mockResolvedValue(true)

    const first = await intraledgerPaymentSendWalletIdForUsdWallet({
      ...sendArgs,
      idempotencyKey: "guard-replay",
      payer: { system: "system-credit" as const },
      authorize,
    })
    const second = await intraledgerPaymentSendWalletIdForUsdWallet({
      ...sendArgs,
      idempotencyKey: "guard-replay",
      payer: { system: "system-credit" as const },
      authorize,
    })

    expect(first).toEqual({ value: "success" })
    expect(second).toEqual({ value: "success" })
    // One attempt-budget point spent, one amount check, one payment.
    expect(authorize).toHaveBeenCalledTimes(1)
    expect(mockPayInvoice).toHaveBeenCalledTimes(1)
  })

  it("returns the guard's rejection without sending, and leaves the key retryable", async () => {
    const rejection = new IntraledgerLimitsExceededError(
      "Cannot transfer more than $125.00 in 24 hours",
    )
    const authorize = jest.fn().mockResolvedValueOnce(rejection).mockResolvedValue(true)

    const blocked = await intraledgerPaymentSendWalletIdForUsdWallet({
      ...sendArgs,
      idempotencyKey: "guard-reject",
      payer: { system: "system-credit" as const },
      authorize,
    })

    expect(blocked).toBe(rejection)
    expect(mockAddInvoice).not.toHaveBeenCalled()
    expect(mockPayInvoice).not.toHaveBeenCalled()

    // An error return is never cached, so the same key still works once the
    // guard allows the send.
    const retried = await intraledgerPaymentSendWalletIdForUsdWallet({
      ...sendArgs,
      idempotencyKey: "guard-reject",
      payer: { system: "system-credit" as const },
      authorize,
    })

    expect(retried).toEqual({ value: "success" })
    expect(mockPayInvoice).toHaveBeenCalledTimes(1)
  })

  it("rejects the same key reused for a different payment instead of replaying", async () => {
    const first = await intraledgerPaymentSendWalletIdForUsdWallet({
      ...sendArgs,
      idempotencyKey: "conflict-key",
    })
    // Same key, but a different amount — a genuinely different payment.
    const second = await intraledgerPaymentSendWalletIdForUsdWallet({
      ...sendArgs,
      amount: 999,
      idempotencyKey: "conflict-key",
    })

    expect(first).toEqual({ value: "success" })
    // Not a silent replay of the first payment's success — a clear conflict.
    expect(second).toBeInstanceOf(IdempotencyKeyReuseError)
    // And the conflicting request did NOT send.
    expect(mockAddInvoice).toHaveBeenCalledTimes(1)
    expect(mockPayInvoice).toHaveBeenCalledTimes(1)
  })
})

describe("internal-transfer marker (ENG-653)", () => {
  // IBEX binds every addInvoice to the on-receive webhook, so the recipient of
  // a system credit (Fygaro top-up, referral payout) or of a split payout would
  // otherwise trigger their own payment splits. The marker is what tells the
  // split pipeline the receive is internal.
  const sendArgs = {
    senderWalletId: senderUsdWalletId,
    recipientWalletId: recipientUsdWalletId,
    amount: 250,
    memo: "marker test",
    payer: { system: "system-credit" as const },
    authorize: allowSend,
  }

  beforeEach(() => {
    jest.clearAllMocks()
    mockCacheStore.clear()
    mockHeldLocks.clear()
    mockRecordInternalTransferInvoice.mockResolvedValue(true)
    mockFindAccountById.mockImplementation(async (accountId: AccountId) =>
      activeAccount(accountId as string),
    )
    mockAddInvoice.mockResolvedValue(ibexAddInvoiceResponse)
    mockPayInvoice.mockResolvedValue(ibexPayResponse(2))
    mockFindWalletById.mockImplementation(async (walletId: WalletId) =>
      wallet({
        id: walletId,
        accountId:
          walletId === senderUsdWalletId ? "sender-account" : "recipient-account",
        currency: WalletCurrency.Usd,
      }),
    )
  })

  it("writes the marker for the recipient invoice before paying it", async () => {
    const order: string[] = []
    mockRecordInternalTransferInvoice.mockImplementation(async () => {
      order.push("marker")
      return true
    })
    mockPayInvoice.mockImplementation(async () => {
      order.push("pay")
      return ibexPayResponse(2)
    })

    const result = await intraledgerPaymentSendWalletIdForUsdWallet(sendArgs)

    expect(result).toEqual({ value: "success" })
    expect(order).toEqual(["marker", "pay"])
    expect(mockRecordInternalTransferInvoice).toHaveBeenCalledWith({
      paymentHash: RECIPIENT_HASH,
      senderWalletId: senderUsdWalletId,
      recipientWalletId: recipientUsdWalletId,
      origin: "intraledger",
    })
  })

  it("returns an error and never pays when the marker write fails", async () => {
    mockRecordInternalTransferInvoice.mockResolvedValue(new Error("mongo down"))

    const result = await intraledgerPaymentSendWalletIdForUsdWallet(sendArgs)

    expect(result).toBeInstanceOf(InternalTransferMarkerError)
    expect(mockPayInvoice).not.toHaveBeenCalled()
  })

  it("leaves the idempotency key retryable after a marker failure", async () => {
    mockRecordInternalTransferInvoice
      .mockResolvedValueOnce(new Error("mongo down"))
      .mockResolvedValue(true)

    const first = await intraledgerPaymentSendWalletIdForUsdWallet({
      ...sendArgs,
      idempotencyKey: "marker-retry",
    })
    const second = await intraledgerPaymentSendWalletIdForUsdWallet({
      ...sendArgs,
      idempotencyKey: "marker-retry",
    })

    expect(first).toBeInstanceOf(InternalTransferMarkerError)
    expect(second).toEqual({ value: "success" })
    expect(mockPayInvoice).toHaveBeenCalledTimes(1)
  })

  it("marks the hash decoded from the bolt11 it pays, over IBEX's reported hash", async () => {
    const bolt11 =
      "lnbc140n1p3k6yzupp53p305l6de6s9xw2j0qaa59pl7lahys4f2uavwncll9z2vq0syvvsdqqcqzpgxqzuysp5mdgsaa734eg7srwx92rsn3hyc4xzt5tphfpadl5c6fanhppwaz4s9qyyssqm6yhnnhl8jltwjtclzk4g7nxr99ycsp4sqd6vksevqh06h8l3gm5fdhtl59t6g3fsalv26sj5zvwhxwlghc9wcfgkrjrtuh4873ejnspc5xksy"
    mockAddInvoice.mockResolvedValue({ invoice: { bolt11, hash: RECIPIENT_HASH } })

    await intraledgerPaymentSendWalletIdForUsdWallet(sendArgs)

    expect(mockRecordInternalTransferInvoice).toHaveBeenCalledWith(
      expect.objectContaining({
        paymentHash: "8862fa7f4dcea0533952783bda143ff7fb7242a9573ac74f1ff944a601f02319",
      }),
    )
  })

  describe("verified Flash transfer record (flashCounterpartyUsername)", () => {
    beforeEach(() => {
      mockRecordVerifiedFlashTransfer.mockResolvedValue(true)
    })

    it("records sender and recipient for the paid hash once IBEX reports success", async () => {
      const result = await intraledgerPaymentSendWalletIdForUsdWallet(sendArgs)

      expect(result).toEqual({ value: "success" })
      expect(mockRecordVerifiedFlashTransfer).toHaveBeenCalledTimes(1)
      expect(mockRecordVerifiedFlashTransfer).toHaveBeenCalledWith({
        paymentHash: RECIPIENT_HASH.toLowerCase(),
        senderWalletId: senderUsdWalletId,
        recipientWalletId: recipientUsdWalletId,
        source: "send",
      })
    })

    it.each([
      ["failed", 3],
      ["in flight", 1],
    ])("records nothing when the payment is %s", async (_label, statusId) => {
      mockPayInvoice.mockResolvedValue(ibexPayResponse(statusId))

      await intraledgerPaymentSendWalletIdForUsdWallet(sendArgs)

      expect(mockRecordVerifiedFlashTransfer).not.toHaveBeenCalled()
    })

    it("records nothing when the payment errors or is never attempted", async () => {
      mockPayInvoice.mockResolvedValue(new Error("ibex down"))
      await intraledgerPaymentSendWalletIdForUsdWallet(sendArgs)
      mockRecordInternalTransferInvoice.mockResolvedValue(new Error("mongo down"))
      await intraledgerPaymentSendWalletIdForUsdWallet(sendArgs)

      expect(mockRecordVerifiedFlashTransfer).not.toHaveBeenCalled()
    })

    it.each([
      ["returns an error", async () => new Error("mongo down")],
      [
        "throws",
        async () => {
          throw new Error("mongo down")
        },
      ],
    ])("keeps the success result when the record write %s", async (_label, impl) => {
      mockRecordVerifiedFlashTransfer.mockImplementation(impl)

      const result = await intraledgerPaymentSendWalletIdForUsdWallet(sendArgs)

      expect(result).toEqual({ value: "success" })
      expect(mockPayInvoice).toHaveBeenCalledTimes(1)
    })
  })

  it("refuses to pay when no payment hash can be read for the invoice", async () => {
    mockAddInvoice.mockResolvedValue({ invoice: { bolt11: "lnbc1recipient" } })

    const result = await intraledgerPaymentSendWalletIdForUsdWallet(sendArgs)

    expect(result).toBeInstanceOf(InternalTransferMarkerError)
    expect(mockRecordInternalTransferInvoice).not.toHaveBeenCalled()
    expect(mockPayInvoice).not.toHaveBeenCalled()
  })
})

describe("intraledger beforePay hook (ENG-653)", () => {
  // The payment-split executor uses this hook to tell an error from minting the
  // recipient invoice (nothing moved, safe to retry) from one from payInvoice.
  beforeEach(() => {
    jest.clearAllMocks()

    mockFindAccountById.mockImplementation(async (accountId: AccountId) =>
      activeAccount(accountId as string),
    )
    mockAddInvoice.mockResolvedValue(ibexAddInvoiceResponse)
    mockPayInvoice.mockResolvedValue(ibexPayResponse(2))
    mockRecordInternalTransferInvoice.mockResolvedValue(true)
    mockFindWalletById.mockImplementation(async (walletId: WalletId) =>
      wallet({
        id: walletId,
        accountId:
          walletId === senderUsdWalletId ? "sender-account" : "recipient-account",
        currency: WalletCurrency.Usd,
      }),
    )
  })

  const sendArgs = {
    senderWalletId: senderUsdWalletId,
    recipientWalletId: recipientUsdWalletId,
    amount: 100,
    memo: "before pay",
    payer: { system: "system-credit" as const },
    authorize: allowSend,
  }

  it("runs right before payInvoice, after the invoice was minted and marked", async () => {
    const order: string[] = []
    mockAddInvoice.mockImplementation(async () => {
      order.push("addInvoice")
      return ibexAddInvoiceResponse
    })
    mockRecordInternalTransferInvoice.mockImplementation(async () => {
      order.push("marker")
      return true
    })
    mockPayInvoice.mockImplementation(async () => {
      order.push("payInvoice")
      return ibexPayResponse(2)
    })

    const result = await intraledgerPaymentSendWalletIdForUsdWallet({
      ...sendArgs,
      beforePay: () => order.push("beforePay"),
    })

    expect(result).toEqual({ value: "success" })
    expect(order).toEqual(["addInvoice", "marker", "beforePay", "payInvoice"])
  })

  it("does not run when addInvoice fails", async () => {
    const beforePay = jest.fn()
    mockAddInvoice.mockResolvedValue(new Error("IBEX 500"))

    const result = await intraledgerPaymentSendWalletIdForUsdWallet({
      ...sendArgs,
      beforePay,
    })

    expect(result).toBeInstanceOf(Error)
    expect(beforePay).not.toHaveBeenCalled()
    expect(mockPayInvoice).not.toHaveBeenCalled()
  })
})
