const mockRecordAbuseStrike = jest.fn()
jest.mock("@app/accounts/record-abuse-strike", () => ({
  AbuseStrikeReasons: { foreignWalletSend: "foreign-wallet-send" },
  recordAbuseStrike: (args: unknown) => mockRecordAbuseStrike(args),
}))

const mockStorageGet = jest.fn()
const mockStorageAdd = jest.fn()
const mockStorageConsume = jest.fn()
const mockFindWalletById = jest.fn()
const mockFindAccountById = jest.fn()
const mockValidOfferFrom = jest.fn()
const mockResolveSelection = jest.fn()
const mockAddInvoice = jest.fn()
const mockGetBankOwner = jest.fn()
const mockGetBankAccounts = jest.fn()

jest.mock("@services/alerts/ops-events", () => ({
  notifyOpsEvent: jest.fn(),
  toDisplayAmount: jest.requireActual("@services/alerts/ops-events").toDisplayAmount,
}))

jest.mock("@config", () => ({
  Cashout: {
    OfferConfig: { fee: 100n as BasisPoints, duration: 3600 as Seconds },
    SkipPayment: false,
  },
  ExchangeRates: {},
}))

jest.mock("@app/cash-wallet-cutover/cashout-routing", () => ({
  resolveCashoutWalletSelection: (...args: unknown[]) => mockResolveSelection(...args),
}))

// CashoutManager reads the Bridge KYC name for its risk signals (ENG-889);
// the real client reads Bridge config at import.
jest.mock("@services/bridge/client", () => ({
  __esModule: true,
  default: {},
}))

jest.mock("@services/ibex/client", () => ({
  __esModule: true,
  default: { addInvoice: (...args: unknown[]) => mockAddInvoice(...args) },
}))

jest.mock("@services/ledger/caching", () => ({
  getBankOwnerIbexAccount: () => mockGetBankOwner(),
}))

jest.mock("@services/email", () => ({
  EmailService: { sendCashoutInitiatedEmail: jest.fn() },
}))

jest.mock("@services/frappe/ErpNext", () => ({
  __esModule: true,
  default: {
    getBankAccountsByCustomer: (...args: unknown[]) => mockGetBankAccounts(...args),
  },
}))

jest.mock("@services/mongoose", () => ({
  AccountsRepository: jest.fn(() => ({
    findById: (...args: unknown[]) => mockFindAccountById(...args),
  })),
  WalletsRepository: jest.fn(() => ({
    findById: (...args: unknown[]) => mockFindWalletById(...args),
  })),
}))

jest.mock("@app/offers/storage/Redis", () => ({
  __esModule: true,
  default: {
    get: (...args: unknown[]) => mockStorageGet(...args),
    add: (...args: unknown[]) => mockStorageAdd(...args),
    consume: (...args: unknown[]) => mockStorageConsume(...args),
  },
}))

jest.mock("@app/offers/ValidOffer", () => ({
  __esModule: true,
  default: { from: (...args: unknown[]) => mockValidOfferFrom(...args) },
}))

jest.mock("@domain/bitcoin/lightning", () => {
  const actual = jest.requireActual("@domain/bitcoin/lightning")
  return {
    ...actual,
    decodeInvoice: jest.fn(() => ({
      destination: "0".repeat(66) as Pubkey,
      paymentHash:
        "8862fa7f4dcea0533952783bda143ff7fb7242a9573ac74f1ff944a601f02319" as PaymentHash,
      paymentRequest: "lnbc1test" as EncodedPaymentRequest,
      milliSatsAmount: 0 as MilliSatoshis,
      description: "",
      cltvDelta: null,
      amount: null,
      paymentAmount: null,
      routeHints: [],
      paymentSecret: null,
      features: [],
      expiresAt: new Date(Date.now() + 600_000),
      isExpired: false,
    })),
  }
})

import CashoutManager from "@app/offers/CashoutManager"
import { AccountCashoutHeldError } from "@domain/accounts"
import { UnknownRepositoryError } from "@domain/errors"
import { notifyOpsEvent } from "@services/alerts/ops-events"
import { OfferAlreadyExecuted, UnknownCacheServiceError } from "@domain/cache"
import { USDAmount, ValidationError } from "@domain/shared"
import { BankAccountUpgradeRequiredError } from "@services/frappe/errors"

const offerId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee" as OfferId
const walletId = "11111111-1111-4111-8111-111111111111" as WalletId
const flashWalletId = "22222222-2222-4222-8222-222222222222" as WalletId
const callerAccountId = "64df1a2b3c4d5e6f78901234" as AccountId
const otherAccountId = "75ef2b3c4d5e6f78901234aa" as AccountId

const amount = USDAmount.cents("50000")
if (amount instanceof Error) throw amount

describe("CashoutManager authorization", () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockGetBankOwner.mockResolvedValue(flashWalletId)
    mockFindWalletById.mockResolvedValue({ id: walletId, accountId: callerAccountId })
    mockFindAccountById.mockResolvedValue({ id: callerAccountId, erpParty: "party-1" })
    mockResolveSelection.mockResolvedValue({
      route: "usd",
      userWalletId: walletId,
      flashWalletId,
    })
    mockAddInvoice.mockResolvedValue({ invoice: { bolt11: "lnbc1test" } })
    mockGetBankAccounts.mockResolvedValue([{ name: "bank-1", currency: "USD" }])
    mockValidOfferFrom.mockResolvedValue({
      details: {},
      execute: jest.fn().mockResolvedValue({ erpSubmitted: true, cashoutId: "c-1" }),
    })
    mockStorageGet.mockResolvedValue({
      details: {
        payment: { userAcct: walletId, flashAcct: flashWalletId, amount },
        payout: { bankAccountId: "bank-1", amount, serviceFee: amount },
      },
    })
    mockStorageAdd.mockResolvedValue({ id: offerId, details: {} })
    mockStorageConsume.mockResolvedValue(true)
  })

  describe("createOffer", () => {
    it("rejects when the walletId belongs to a different account", async () => {
      // Given a wallet owned by someone other than the caller
      mockFindWalletById.mockResolvedValue({ id: walletId, accountId: otherAccountId })

      // When the caller requests an offer against that wallet
      const result = await CashoutManager.createOffer(
        walletId,
        amount,
        "bank-1",
        callerAccountId,
      )

      // Then it is rejected before any money-moving side effect runs
      expect(result).toBeInstanceOf(ValidationError)
      expect(mockResolveSelection).not.toHaveBeenCalled()
      expect(mockAddInvoice).not.toHaveBeenCalled()
      expect(mockStorageAdd).not.toHaveBeenCalled()
    })

    it("asks for the account upgrade when there is no ERPNext customer", async () => {
      // Given an account that never completed its upgrade
      mockFindAccountById.mockResolvedValue({ id: callerAccountId })

      // When it requests an offer
      const result = await CashoutManager.createOffer(
        walletId,
        amount,
        "bank-1",
        callerAccountId,
      )

      // Then the refusal is one the API can explain, and no invoice exists
      expect(result).toBeInstanceOf(BankAccountUpgradeRequiredError)
      expect(mockAddInvoice).not.toHaveBeenCalled()
    })

    it("proceeds when the walletId belongs to the caller", async () => {
      // Given the default fixtures (wallet owned by callerAccountId)

      // When the caller requests an offer against their own wallet
      const result = await CashoutManager.createOffer(
        walletId,
        amount,
        "bank-1",
        callerAccountId,
      )

      // Then the offer is created
      expect(result).not.toBeInstanceOf(Error)
      if (result instanceof Error) throw result
      expect(result.id).toEqual(offerId)
    })
  })

  describe("executeCashout", () => {
    it("rejects when the provided walletId belongs to a different account", async () => {
      // Given a caller presenting a wallet owned by someone else
      mockFindWalletById.mockResolvedValue({ id: walletId, accountId: otherAccountId })

      // When the caller executes an offer with that wallet
      const result = await CashoutManager.executeCashout(
        offerId,
        walletId,
        callerAccountId,
      )

      // Then it is rejected before validation/execution runs
      expect(result).toBeInstanceOf(ValidationError)
      expect(mockValidOfferFrom).not.toHaveBeenCalled()
    })

    it("proceeds when the provided walletId belongs to the caller", async () => {
      // Given the default fixtures (provided + settlement wallet both caller-owned)

      // When the caller executes their offer
      const result = await CashoutManager.executeCashout(
        offerId,
        walletId,
        callerAccountId,
      )

      // Then execution proceeds
      expect(result).not.toBeInstanceOf(Error)
      expect(mockValidOfferFrom).toHaveBeenCalled()
    })
  })

  describe("executeCashout single-use gate", () => {
    const mockExecute = jest.fn()

    beforeEach(() => {
      mockExecute.mockResolvedValue({ erpSubmitted: true, cashoutId: "c-1" })
      mockValidOfferFrom.mockResolvedValue({ details: {}, execute: mockExecute })
    })

    it("strikes a caller who presents another account's offer", async () => {
      const settlementWalletId = "33333333-3333-4333-8333-333333333333" as WalletId
      mockStorageGet.mockResolvedValue({
        details: { payment: { userAcct: settlementWalletId, amount } },
      })
      mockFindWalletById.mockImplementation(async (id: WalletId) => ({
        id,
        accountId: id === walletId ? callerAccountId : otherAccountId,
      }))

      const result = await CashoutManager.executeCashout(
        offerId,
        walletId,
        callerAccountId,
      )

      expect(result).toBeInstanceOf(ValidationError)
      expect(mockRecordAbuseStrike).toHaveBeenCalledWith({
        accountId: callerAccountId,
        reason: "foreign-wallet-send",
      })
      expect(mockStorageConsume).not.toHaveBeenCalled()
      expect(mockExecute).not.toHaveBeenCalled()
    })

    it("keeps the offer when the ownership read fails", async () => {
      // The caller's wallet, the settlement wallet, then the last check.
      const own = { id: walletId, accountId: callerAccountId }
      mockFindWalletById
        .mockResolvedValueOnce(own)
        .mockResolvedValueOnce(own)
        .mockResolvedValueOnce(new UnknownRepositoryError("down"))

      const result = await CashoutManager.executeCashout(
        offerId,
        walletId,
        callerAccountId,
      )

      expect(result).toBeInstanceOf(UnknownRepositoryError)
      expect(mockStorageConsume).not.toHaveBeenCalled()
    })

    it("consumes the offer, then executes it", async () => {
      // Given the default fixtures (consume wins)

      // When the caller executes their offer
      const result = await CashoutManager.executeCashout(
        offerId,
        walletId,
        callerAccountId,
      )

      // Then the offer is consumed before it is executed
      expect(result).not.toBeInstanceOf(Error)
      expect(mockStorageConsume).toHaveBeenCalledTimes(1)
      expect(mockStorageConsume).toHaveBeenCalledWith(offerId)
      expect(mockExecute).toHaveBeenCalledTimes(1)
      expect(mockStorageConsume.mock.invocationCallOrder[0]).toBeLessThan(
        mockExecute.mock.invocationCallOrder[0],
      )
    })

    it("returns OfferAlreadyExecuted without executing when the consume is lost", async () => {
      // Given a concurrent execution of the same offer consumed it first
      const alreadyExecuted = new OfferAlreadyExecuted()
      mockStorageConsume.mockResolvedValue(alreadyExecuted)

      // When the caller executes the offer
      const result = await CashoutManager.executeCashout(
        offerId,
        walletId,
        callerAccountId,
      )

      // Then nothing is drafted or paid and the typed error comes back
      expect(result).toBe(alreadyExecuted)
      expect(mockExecute).not.toHaveBeenCalled()
    })

    it("does not execute when the consume fails on a Redis error", async () => {
      // Given Redis fails the DEL
      const redisDown = new UnknownCacheServiceError("connection reset")
      mockStorageConsume.mockResolvedValue(redisDown)

      // When the caller executes the offer
      const result = await CashoutManager.executeCashout(
        offerId,
        walletId,
        callerAccountId,
      )

      // Then the payout is refused (fail closed)
      expect(result).toBe(redisDown)
      expect(mockExecute).not.toHaveBeenCalled()
    })

    it("does not consume an offer that fails validation", async () => {
      // Given the offer no longer validates (e.g. ERPNext bank lookup failed)
      mockValidOfferFrom.mockResolvedValue(new ValidationError("bank lookup failed"))

      // When the caller executes the offer
      const result = await CashoutManager.executeCashout(
        offerId,
        walletId,
        callerAccountId,
      )

      // Then the offer stays available for a retry
      expect(result).toBeInstanceOf(ValidationError)
      expect(mockStorageConsume).not.toHaveBeenCalled()
    })

    it("does not consume when the presented wallet belongs to another account", async () => {
      // Given a caller presenting someone else's wallet
      mockFindWalletById.mockResolvedValue({ id: walletId, accountId: otherAccountId })

      // When the caller executes the offer
      const result = await CashoutManager.executeCashout(
        offerId,
        walletId,
        callerAccountId,
      )

      // Then it is rejected and the owner's offer is left intact
      expect(result).toBeInstanceOf(ValidationError)
      expect(mockStorageConsume).not.toHaveBeenCalled()
    })

    it("does not consume another account's offer presented with the caller's own wallet", async () => {
      // Given the caller's own wallet, but an offer that settles from a wallet
      // on another account
      mockFindWalletById
        .mockResolvedValueOnce({ id: walletId, accountId: callerAccountId })
        .mockResolvedValueOnce({ id: walletId, accountId: otherAccountId })

      // When the caller executes that offer
      const result = await CashoutManager.executeCashout(
        offerId,
        walletId,
        callerAccountId,
      )

      // Then it is rejected, so the caller cannot burn the owner's offer
      expect(result).toBeInstanceOf(ValidationError)
      expect(mockStorageConsume).not.toHaveBeenCalled()
      expect(mockExecute).not.toHaveBeenCalled()
    })
  })

  // ENG-889: a hold placed when Bridge restricts or offboards the customer.
  describe("cash-out hold", () => {
    const heldAccount = {
      id: callerAccountId,
      erpParty: "party-1",
      cashoutHold: {
        reason: "Bridge customer cust_1 went from active to offboarded",
        source: "bridge-customer-status",
        setAt: new Date(),
      },
    }

    it("refuses to create an offer, before any invoice is made", async () => {
      mockFindAccountById.mockResolvedValue(heldAccount)

      const result = await CashoutManager.createOffer(
        walletId,
        amount,
        "bank-1",
        callerAccountId,
      )

      expect(result).toBeInstanceOf(AccountCashoutHeldError)
      expect((result as Error).message).toBe(
        "Cash out is unavailable for this account. Please contact support.",
      )
      expect(mockAddInvoice).not.toHaveBeenCalled()
      expect(mockStorageAdd).not.toHaveBeenCalled()
    })

    it("refuses to execute an offer made before the hold, without consuming it", async () => {
      mockFindAccountById.mockResolvedValue(heldAccount)

      const result = await CashoutManager.executeCashout(
        offerId,
        walletId,
        callerAccountId,
      )

      expect(result).toBeInstanceOf(AccountCashoutHeldError)
      expect(mockFindAccountById).toHaveBeenCalledWith(callerAccountId)
      expect(mockValidOfferFrom).not.toHaveBeenCalled()
      expect(mockStorageConsume).not.toHaveBeenCalled()
      expect(notifyOpsEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          flow: "cashout",
          phase: "refused",
          step: "cashout-hold",
        }),
      )
      expect(notifyOpsEvent).not.toHaveBeenCalledWith(
        expect.objectContaining({ phase: "initiated" }),
      )
    })

    // The risk read can take seconds (ENG-889 review): a hold placed while it
    // runs must still stop the payout, and the offer must survive for a retry
    // once the hold is released.
    it("refuses a hold placed after the first check, before consuming the offer", async () => {
      mockFindAccountById
        .mockResolvedValueOnce({ ...heldAccount, cashoutHold: undefined })
        .mockResolvedValue(heldAccount)

      const result = await CashoutManager.executeCashout(
        offerId,
        walletId,
        callerAccountId,
      )

      expect(result).toBeInstanceOf(AccountCashoutHeldError)
      expect(mockStorageConsume).not.toHaveBeenCalled()
      const lastAccountRead =
        mockFindAccountById.mock.invocationCallOrder[
          mockFindAccountById.mock.invocationCallOrder.length - 1
        ]
      expect(mockValidOfferFrom.mock.invocationCallOrder[0]).toBeLessThan(lastAccountRead)
      expect(notifyOpsEvent).toHaveBeenCalledWith(
        expect.objectContaining({ phase: "refused", step: "cashout-hold" }),
      )
    })

    it("refuses to execute when the account cannot be read (fail closed)", async () => {
      mockFindAccountById.mockResolvedValue(new UnknownRepositoryError("down"))

      const result = await CashoutManager.executeCashout(
        offerId,
        walletId,
        callerAccountId,
      )

      expect(result).toBeInstanceOf(Error)
      expect(mockStorageConsume).not.toHaveBeenCalled()
    })

    it("executes once the hold is released", async () => {
      mockFindAccountById.mockResolvedValue({ ...heldAccount, cashoutHold: undefined })

      const result = await CashoutManager.executeCashout(
        offerId,
        walletId,
        callerAccountId,
      )

      expect(result).not.toBeInstanceOf(Error)
      expect(mockStorageConsume).toHaveBeenCalledTimes(1)
    })
  })
})
