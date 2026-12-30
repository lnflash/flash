import crypto from "crypto"

// Who owns the paying wallet, as authorizeWalletSpend asks it: the caller.
const mockHasPermissions = jest.fn<Promise<boolean>, unknown[]>(async () => true)
jest.mock("@app/accounts/has-permissions", () => ({
  hasPermissions: (...args: unknown[]) => mockHasPermissions(...args),
}))

jest.mock("@services/tracing", () => ({
  wrapAsyncFunctionsToRunInSpan: ({
    fns,
  }: {
    namespace: string
    fns: Record<string, (...args: unknown[]) => unknown>
  }) => fns,
}))

jest.mock("@config", () => ({
  BridgeConfig: {
    enabled: true,
    minWithdrawalAmount: 10,
    developerFeePercent: 2,
    developerFeeMaxUsd: 100,
  },
  // Minimal stubs so schema.ts can run its module-level initialisation
  getFeesConfig: jest.fn().mockReturnValue({
    depositFeeVariable: 0,
    depositFeeFixed: 0,
    withdrawFeeVariable: 0,
    withdrawFeeFixed: 0,
  }),
  getDefaultAccountsConfig: jest
    .fn()
    .mockReturnValue({ initialStatus: "active", initialLevel: 0, maxCurrencies: 5 }),
  getDefaultFCMTopics: jest.fn().mockReturnValue([]),
  Levels: [0, 1, 2, 3],
  getI18nInstance: jest.fn().mockReturnValue({ __: jest.fn() }),
}))

jest.mock("@services/logger", () => ({
  baseLogger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}))

const MOCK_WITHDRAWAL_FEE_ESTIMATE = {
  flashFeePercent: "2",
  flashFee: "1.00",
  estimatedBridgeFeePercent: "0.6",
  estimatedBridgeFee: "0.30",
  estimatedGasBuffer: "1.00",
  estimatedCustomerFee: "2.30",
}

jest.mock("@services/bridge/withdrawal-fees", () => {
  const actual = jest.requireActual("@services/bridge/withdrawal-fees")
  return {
    ...actual,
    resolveWithdrawalCustomerFeeEstimate: jest.fn(),
  }
})

jest.mock("@services/mongoose/bridge-accounts", () => ({
  createVirtualAccount: jest.fn(),
  findVirtualAccountByAccountId: jest.fn(),
  createExternalAccount: jest.fn(),
  createWithdrawal: jest.fn(),
  findPendingWithdrawalWithoutTransfer: jest.fn(),
  findExternalAccountsByAccountId: jest.fn(),
  markExternalAccountsMissingFromBridge: jest.fn(),
  ensureDefaultExternalAccount: jest.fn(),
  setDefaultExternalAccount: jest.fn(),
  deleteExternalAccount: jest.fn(),
  updateWithdrawalFeeEstimates: jest.fn(),
  bridgeWithdrawalRecordId: jest.requireActual("@services/mongoose/bridge-accounts")
    .bridgeWithdrawalRecordId,
  updateWithdrawalTransferId: jest.fn(),
  findWithdrawalById: jest.fn(),
  findWithdrawalsByAccountId: jest.fn(),
  cancelWithdrawal: jest.fn(),
  updateWithdrawalOnchainSend: jest.fn(),
  updateWithdrawalSendFailed: jest.fn(),
}))

jest.mock("@services/bridge/client", () => ({
  __esModule: true,
  default: {
    createKycLink: jest.fn(),
    createVirtualAccount: jest.fn(),
    createExternalAccount: jest.fn(),
    deleteExternalAccount: jest.fn(),
    createTransfer: jest.fn(),
    listExternalAccounts: jest.fn(),
    getCustomer: jest.fn().mockResolvedValue({ status: "active" }),
  },
}))

jest.mock("@services/ibex/client", () => ({
  __esModule: true,
  default: {
    getEthereumUsdtOption: jest.fn(),
    createCryptoReceiveInfo: jest.fn(),
    getCryptoSendRequirements: jest.fn(),
    createCryptoSendInfo: jest.fn(),
    sendOnchain: jest.fn(),
    sendCrypto: jest.fn(),
  },
}))

jest.mock("@services/mongoose/accounts", () => ({
  AccountsRepository: jest.fn(),
}))

jest.mock("@services/mongoose/wallets", () => ({
  WalletsRepository: jest.fn(),
}))

jest.mock("@app/wallets/get-balance-for-wallet", () => ({
  getBalanceForWallet: jest.fn(),
}))

jest.mock("@services/kratos", () => ({
  IdentityRepository: jest.fn(),
}))

jest.mock("@domain/primitives/bridge", () => ({
  toBridgeCustomerId: (id: string) => id,
  toBridgeExternalAccountId: (id: string) => id,
}))

// USDTAmount stand-in: the real type is not exported from @domain/shared.
// We spread the real module and inject a minimal class so `instanceof USDTAmount`
// guards in the service are satisfied during tests.
jest.mock("@domain/shared", () => {
  class USDTAmount {
    static currencyId = 29

    ibexValue: number

    constructor(ibexValue: number) {
      this.ibexValue = ibexValue
    }

    toIbex() {
      return this.ibexValue
    }

    static fromNumber(value: number | string) {
      return new USDTAmount(Number(value))
    }
  }
  return { ...jest.requireActual("@domain/shared"), USDTAmount }
})

jest.mock("@app/bridge/send-withdrawal-notification", () => ({
  sendBridgeWithdrawalNotificationBestEffort: jest.fn().mockResolvedValue(undefined),
}))

// Plaid link-token store pulls RedisCacheService; keep unit suites offline.
jest.mock("@services/cache", () => ({
  RedisCacheService: () => ({
    set: jest.fn().mockResolvedValue(true),
    get: jest.fn().mockResolvedValue(undefined),
    clear: jest.fn().mockResolvedValue(true),
  }),
}))

import BridgeService, { deriveWithdrawalIdempotencyKey } from "@services/bridge"
import * as BridgeAccountsRepo from "@services/mongoose/bridge-accounts"
import BridgeClient from "@services/bridge/client"
import { AccountsRepository } from "@services/mongoose/accounts"
import { WalletsRepository } from "@services/mongoose/wallets"
import { getBalanceForWallet } from "@app/wallets/get-balance-for-wallet"
import IbexClient from "@services/ibex/client"
import { CouldNotFindError, InactiveAccountError, RepositoryError } from "@domain/errors"
import { AccountCashoutHeldError } from "@domain/accounts"
import { IdentityRepository } from "@services/kratos"
import {
  BridgeKycEmailInUseError,
  BridgeKycEmailNotVerifiedError,
  BridgeAccountLevelError,
} from "@services/bridge/errors"
import { sendBridgeWithdrawalNotificationBestEffort } from "@app/bridge/send-withdrawal-notification"

// ── Fixtures ──────────────────────────────────────────────────────────────────

const ACCOUNT_ID = "account-001" as AccountId
const EXTERNAL_ACCOUNT_ID = "ext-account-001"
const AMOUNT = "50"
const CUSTOMER_ID = "cust-001"
const ETHEREUM_ADDRESS = "ETH_ADDR_001"
const TRANSFER_ID = "transfer-bridge-001"
const WITHDRAWAL_ID = "withdrawal-mongo-001"
const USDT_WALLET_ID = "ibex-eth-usdt-wallet-001"
const BRIDGE_DEPOSIT_ADDRESS = "0xbridgeDepositAddress"
const IBEX_PAYOUT_ID = "ibex-payout-001"
const IBEX_CRYPTO_SEND_REQUIREMENTS_ID = "send-requirements-001"
const IBEX_CRYPTO_SEND_INFO_ID = "send-info-001"
const RECEIVE_INFO_ID = "receive-info-001"
const VIRTUAL_ACCOUNT_ID = "virtual-account-001"
const CREATED_AT = new Date("2026-01-01T00:00:00Z")
const STALE_EXTERNAL_ACCOUNT_ID = "stale-ext-account-001"

const mockAccount = {
  id: ACCOUNT_ID,
  level: 2,
  status: "active",
  bridgeCustomerId: CUSTOMER_ID,
  bridgeEthereumAddress: ETHEREUM_ADDRESS,
  bridgeKycStatus: "approved",
  kratosUserId: "kratos-001",
}

// ENG-889: placed when Bridge restricted or offboarded the customer.
const HOLD = {
  reason: "Bridge customer cust-001 went from active to deposits_restricted",
  source: "bridge-customer-status",
  setAt: new Date("2026-11-19T00:00:00Z"),
}

const makeRow = (id: string, overrides: Record<string, unknown> = {}) => ({
  id,
  accountId: ACCOUNT_ID as string,
  amount: AMOUNT,
  currency: "usdt",
  externalAccountId: EXTERNAL_ACCOUNT_ID,
  status: "pending" as const,
  flashFeePercent: "2",
  flashFee: "1.00",
  estimatedBridgeFeePercent: "0.6",
  estimatedBridgeFee: "0.30",
  estimatedGasBuffer: "1.00",
  estimatedCustomerFee: "2.30",
  bridgeTransferId: undefined,
  failureReason: undefined,
  createdAt: CREATED_AT,
  ...overrides,
})

const mockTransfer = {
  id: TRANSFER_ID,
  amount: AMOUNT,
  currency: "usd",
  state: "pending",
  source_deposit_instructions: {
    payment_rail: "ethereum",
    currency: "usdt",
    to_address: BRIDGE_DEPOSIT_ADDRESS,
  },
  receipt: {
    initial_amount: AMOUNT,
    developer_fee: "1.00",
    exchange_fee: "0.10",
    subtotal_amount: "48.90",
    final_amount: "48.90",
  },
}

const mockVirtualAccount = {
  id: VIRTUAL_ACCOUNT_ID,
  source_deposit_instructions: {
    bank_name: "Test Bank",
    bank_routing_number: "123456789",
    bank_account_number: "123456789012",
  },
}

const mockBridgeExternalAccount = {
  id: EXTERNAL_ACCOUNT_ID,
  customer_id: CUSTOMER_ID,
  account_owner_name: "Dread",
  account_type: "us",
  currency: "usd",
  bank_name: "Test Bank",
  account_number_last_4: "1111",
  active: true,
  created_at: "2026-01-01T00:00:00Z",
}

const makeWallet = (id: string, currency: string) => ({
  id,
  accountId: ACCOUNT_ID,
  type: "checking",
  currency,
})

// ── Helpers ───────────────────────────────────────────────────────────────────

const getUSDTAmount = (ibex: number) => {
  const { USDTAmount } = jest.requireMock("@domain/shared") as {
    USDTAmount: new (ibexValue: number) => { toIbex: () => number }
  }
  return new USDTAmount(ibex)
}

const expectSuccess = <T>(result: T | Error): T => {
  expect(result).not.toBeInstanceOf(Error)
  if (result instanceof Error) throw result
  return result
}

/** Sets up the guards common to requestWithdrawal and initiateWithdrawal. */
const setupGuards = () => {
  ;(AccountsRepository as jest.Mock).mockReturnValue({
    findById: jest.fn().mockResolvedValue(mockAccount),
    update: jest.fn(),
    updateBridgeFields: jest.fn(),
  })
  ;(WalletsRepository as jest.Mock).mockReturnValue({
    listByAccountId: jest
      .fn()
      .mockResolvedValue([{ id: USDT_WALLET_ID, currency: "USDT", type: "checking" }]),
    persistNew: jest.fn(),
  })
  ;(getBalanceForWallet as jest.Mock).mockResolvedValue(getUSDTAmount(1000))
  ;(BridgeAccountsRepo.findExternalAccountsByAccountId as jest.Mock).mockResolvedValue([
    {
      bridgeExternalAccountId: EXTERNAL_ACCOUNT_ID,
      bankName: "Test Bank",
      accountNumberLast4: "1111",
      status: "verified",
      isDefault: true,
    },
  ])
  ;(BridgeAccountsRepo.createExternalAccount as jest.Mock).mockResolvedValue({
    bridgeExternalAccountId: EXTERNAL_ACCOUNT_ID,
    bankName: "Test Bank",
    accountNumberLast4: "1111",
    status: "verified",
    isDefault: true,
  })
  ;(
    BridgeAccountsRepo.markExternalAccountsMissingFromBridge as jest.Mock
  ).mockResolvedValue({ modifiedCount: 0 })
  ;(BridgeAccountsRepo.ensureDefaultExternalAccount as jest.Mock).mockResolvedValue({
    bridgeExternalAccountId: EXTERNAL_ACCOUNT_ID,
    bankName: "Test Bank",
    accountNumberLast4: "1111",
    status: "verified",
    isDefault: true,
  })
  ;(BridgeClient.listExternalAccounts as jest.Mock).mockResolvedValue({
    data: [mockBridgeExternalAccount],
    has_more: false,
  })
  ;(BridgeAccountsRepo.updateWithdrawalTransferId as jest.Mock).mockResolvedValue({
    ...makeRow(WITHDRAWAL_ID),
    bridgeTransferId: TRANSFER_ID,
    status: "submitted" as const,
    bridgeDepositAddress: BRIDGE_DEPOSIT_ADDRESS,
    bridgeDeveloperFee: "1.00",
    bridgeExchangeFee: "0.10",
    subtotalAmount: "48.90",
    finalAmount: "48.90",
  })
  ;(BridgeAccountsRepo.updateWithdrawalOnchainSend as jest.Mock).mockResolvedValue({
    ...makeRow(WITHDRAWAL_ID),
    bridgeTransferId: TRANSFER_ID,
    bridgeDepositAddress: BRIDGE_DEPOSIT_ADDRESS,
    bridgeDeveloperFee: "1.00",
    bridgeExchangeFee: "0.10",
    subtotalAmount: "48.90",
    finalAmount: "48.90",
    ibexPayoutId: IBEX_PAYOUT_ID,
    status: "usdt_sent" as const,
  })
  ;(BridgeClient.createTransfer as jest.Mock).mockResolvedValue(mockTransfer)
  ;(IbexClient.sendOnchain as jest.Mock).mockResolvedValue({
    status: "PENDING",
    transactionHub: { id: IBEX_PAYOUT_ID },
  })
  ;(IbexClient.getCryptoSendRequirements as jest.Mock).mockResolvedValue({
    requirementsId: IBEX_CRYPTO_SEND_REQUIREMENTS_ID,
    data: { address: { required: true } },
  })
  ;(IbexClient.createCryptoSendInfo as jest.Mock).mockResolvedValue({
    id: IBEX_CRYPTO_SEND_INFO_ID,
    name: `bridge-withdrawal-${WITHDRAWAL_ID}`,
    data: { address: BRIDGE_DEPOSIT_ADDRESS },
  })
  ;(IbexClient.sendCrypto as jest.Mock).mockResolvedValue({
    transaction: { id: IBEX_PAYOUT_ID, status: "PENDING" },
  })
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe("deriveWithdrawalIdempotencyKey", () => {
  it('returns sha256("withdrawal:<rowId>") as a hex string', () => {
    const rowId = "507f1f77bcf86cd799439011"
    const expected = crypto
      .createHash("sha256")
      .update(`withdrawal:${rowId}`)
      .digest("hex")

    expect(deriveWithdrawalIdempotencyKey(rowId)).toBe(expected)
  })

  it("produces distinct keys for distinct row IDs", () => {
    expect(deriveWithdrawalIdempotencyKey("id-alpha")).not.toBe(
      deriveWithdrawalIdempotencyKey("id-beta"),
    )
  })

  it("is deterministic — same input always returns same output", () => {
    const rowId = "507f1f77bcf86cd799439011"
    expect(deriveWithdrawalIdempotencyKey(rowId)).toBe(
      deriveWithdrawalIdempotencyKey(rowId),
    )
  })

  it("output is a 64-character lowercase hex string (sha256)", () => {
    const key = deriveWithdrawalIdempotencyKey("any-id")
    expect(key).toMatch(/^[0-9a-f]{64}$/)
  })
})

/**
 * Linear ENG-296 — ETH-USDT Cash Wallet + Bridge virtual account
 */
describe("initiateKyc — whose email, whose customer", () => {
  const OWN_EMAIL = "owner@example.com"
  const NEW_CUSTOMER = "cust-new"
  const EXISTING_CUSTOMER = "cust-existing"
  const kycAccount = {
    ...mockAccount,
    bridgeCustomerId: undefined,
    bridgeKycStatus: undefined,
    username: "alice",
  }
  const links = (customer_id: string) => ({
    kyc_link: `https://bridge.example/kyc/${customer_id}`,
    tos_link: `https://bridge.example/tos/${customer_id}`,
    customer_id,
  })
  const existingLinkError = () =>
    Object.assign(new Error("kyc link exists"), {
      statusCode: 400,
      response: { existing_kyc_link: links(EXISTING_CUSTOMER) },
    })

  let updateBridgeFields: jest.Mock
  let findByBridgeCustomerId: jest.Mock
  const createKycLink = BridgeClient.createKycLink as jest.Mock

  const setIdentity = (identity: { email?: string; emailVerified?: boolean }) =>
    (IdentityRepository as jest.Mock).mockReturnValue({
      getIdentity: jest.fn().mockResolvedValue(identity),
    })

  const start = (email?: string) =>
    BridgeService.initiateKyc({
      accountId: ACCOUNT_ID as AccountId,
      email,
      full_name: "Alice A",
    })

  beforeEach(() => {
    jest.clearAllMocks()
    updateBridgeFields = jest.fn().mockResolvedValue(kycAccount)
    findByBridgeCustomerId = jest.fn().mockResolvedValue(new CouldNotFindError())
    ;(AccountsRepository as jest.Mock).mockReturnValue({
      findById: jest.fn().mockResolvedValue(kycAccount),
      updateBridgeFields,
      findByBridgeCustomerId,
    })
    setIdentity({ email: OWN_EMAIL, emailVerified: true })
    createKycLink.mockResolvedValue(links(NEW_CUSTOMER))
  })

  it("sends the account's own verified email to Bridge, never the typed one", async () => {
    const result = expectSuccess(await start("victim@example.com"))

    expect(createKycLink).toHaveBeenCalledWith(
      expect.objectContaining({ email: OWN_EMAIL }),
    )
    expect(result.customerId).toBe(NEW_CUSTOMER)
    expect(updateBridgeFields).toHaveBeenCalledWith(ACCOUNT_ID, {
      bridgeCustomerId: NEW_CUSTOMER,
      bridgeKycStatus: "open",
    })
  })

  it.each([
    ["no email on the identity", {}],
    ["an unverified email", { email: "victim@example.com", emailVerified: false }],
  ])(
    "refuses with %s, without calling Bridge, even when an email is typed",
    async (_, identity) => {
      setIdentity(identity)

      const result = await start("victim@example.com")

      expect(result).toBeInstanceOf(BridgeKycEmailNotVerifiedError)
      expect(createKycLink).not.toHaveBeenCalled()
      expect(updateBridgeFields).not.toHaveBeenCalled()
    },
  )

  describe("Bridge already has a customer for the email", () => {
    beforeEach(() => createKycLink.mockRejectedValue(existingLinkError()))

    it("refuses and returns no link when another active account holds that customer", async () => {
      findByBridgeCustomerId.mockResolvedValue({ id: "other-account", status: "active" })

      const result = await start()

      expect(result).toBeInstanceOf(BridgeKycEmailInUseError)
      expect(findByBridgeCustomerId).toHaveBeenCalledWith(EXISTING_CUSTOMER)
      expect(updateBridgeFields).not.toHaveBeenCalled()
    })

    it("refuses when the other holder is locked: only a closed account frees the customer", async () => {
      findByBridgeCustomerId.mockResolvedValue({ id: "other-account", status: "locked" })

      expect(await start()).toBeInstanceOf(BridgeKycEmailInUseError)
      expect(updateBridgeFields).not.toHaveBeenCalled()
    })

    it("adopts the customer when nobody holds it", async () => {
      const result = expectSuccess(await start())

      expect(result.customerId).toBe(EXISTING_CUSTOMER)
      expect(updateBridgeFields).toHaveBeenCalledWith(ACCOUNT_ID, {
        bridgeCustomerId: EXISTING_CUSTOMER,
        bridgeKycStatus: "not_started",
      })
    })

    it("adopts the customer when its only holder is a closed account (same person signing up again)", async () => {
      findByBridgeCustomerId.mockResolvedValue({ id: "old-account", status: "closed" })

      expectSuccess(await start())
      expect(updateBridgeFields).toHaveBeenCalledTimes(1)
    })

    it("adopts the customer when this account already holds it", async () => {
      findByBridgeCustomerId.mockResolvedValue({ id: ACCOUNT_ID, status: "active" })

      expectSuccess(await start())
      expect(updateBridgeFields).toHaveBeenCalledTimes(1)
    })

    describe("the account already has that customer and starts again", () => {
      const RETRY = { startedAt: expect.any(Date), seenAt: expect.any(Date) }
      const written = () => updateBridgeFields.mock.calls[0][1]

      const holding = (bridgeKycStatus?: string, bridgeKycRetry?: BridgeKycRetry) => {
        ;(AccountsRepository as jest.Mock).mockReturnValue({
          findById: jest.fn().mockResolvedValue({
            ...kycAccount,
            bridgeCustomerId: EXISTING_CUSTOMER,
            bridgeKycStatus,
            bridgeKycRetry,
          }),
          updateBridgeFields,
          findByBridgeCustomerId: jest.fn().mockResolvedValue({ id: ACCOUNT_ID }),
        })
      }

      it("keeps a rejected status, so the old rejection is not announced again, and notes the retry", async () => {
        holding("rejected")

        expectSuccess(await start())

        expect(updateBridgeFields).toHaveBeenCalledWith(ACCOUNT_ID, {
          bridgeCustomerId: EXISTING_CUSTOMER,
          bridgeKycRetry: RETRY,
        })
      })

      describe("an earlier try is still waited for", () => {
        const earlier = {
          startedAt: new Date("2026-01-05T10:00:00.000Z"),
          seenAt: new Date("2026-01-05T10:01:00.000Z"),
        }
        const getCustomer = BridgeClient.getCustomer as jest.Mock

        beforeEach(() => holding("rejected", earlier))

        it.each([
          [
            "the customer was not told its result yet",
            () =>
              getCustomer.mockResolvedValueOnce({
                updated_at: "2026-01-05T10:15:37.456Z",
              }),
          ],
          [
            "Bridge cannot be read",
            () => getCustomer.mockRejectedValueOnce(new Error("timeout")),
          ],
        ])("leaves that wait alone when %s", async (_, bridge) => {
          bridge()

          expectSuccess(await start())

          expect(written()).toEqual({ bridgeCustomerId: EXISTING_CUSTOMER })
          // Asking for the link touches the customer, so the read comes first.
          expect(getCustomer.mock.invocationCallOrder[0]).toBeLessThan(
            createKycLink.mock.invocationCallOrder[0],
          )
        })

        it("waits from the new start when nothing was sent in it", async () => {
          getCustomer.mockResolvedValueOnce({ updated_at: "2026-01-05T10:00:12.000Z" })

          expectSuccess(await start())

          const { startedAt, seenAt } = written().bridgeKycRetry
          expect(startedAt).not.toEqual(earlier.startedAt)
          expect(seenAt.getTime() - startedAt.getTime()).toBe(60_000)
        })
      })

      it("returns no link when the start could not be stored", async () => {
        holding("rejected")
        updateBridgeFields.mockResolvedValueOnce(new RepositoryError("down"))

        expect(await start()).toBeInstanceOf(RepositoryError)
      })

      it.each(["incomplete", "under_review", "offboarded"])(
        "keeps a status of %s without waiting for a retry",
        async (status) => {
          holding(status)

          expectSuccess(await start())

          expect(updateBridgeFields).toHaveBeenCalledWith(ACCOUNT_ID, {
            bridgeCustomerId: EXISTING_CUSTOMER,
          })
        },
      )

      it("sets a first status when none was stored", async () => {
        holding(undefined)

        expectSuccess(await start())

        expect(updateBridgeFields).toHaveBeenCalledWith(ACCOUNT_ID, {
          bridgeCustomerId: EXISTING_CUSTOMER,
          bridgeKycStatus: "not_started",
        })
      })

      it("keeps the status when Bridge answers with a new link for the same customer", async () => {
        holding("rejected")
        createKycLink.mockReset().mockResolvedValue(links(EXISTING_CUSTOMER))

        expectSuccess(await start())

        expect(updateBridgeFields).toHaveBeenCalledWith(ACCOUNT_ID, {
          bridgeCustomerId: EXISTING_CUSTOMER,
          bridgeKycRetry: RETRY,
        })
      })
    })

    it("does not write when the holder lookup fails", async () => {
      findByBridgeCustomerId.mockResolvedValue(new RepositoryError("down"))

      expect(await start()).toBeInstanceOf(RepositoryError)
      expect(updateBridgeFields).not.toHaveBeenCalled()
    })
  })

  it("refuses a freshly created link too, if another account already holds that customer", async () => {
    findByBridgeCustomerId.mockResolvedValue({ id: "other-account", status: "active" })

    expect(await start()).toBeInstanceOf(BridgeKycEmailInUseError)
    expect(updateBridgeFields).not.toHaveBeenCalled()
  })
})

describe("getKycRejectionReasons", () => {
  const getCustomer = BridgeClient.getCustomer as jest.Mock
  const reasonsFor = (account: Record<string, unknown>) => {
    ;(AccountsRepository as jest.Mock).mockReturnValue({
      findById: jest.fn().mockResolvedValue({ ...mockAccount, ...account }),
    })
    return BridgeService.getKycRejectionReasons(ACCOUNT_ID as AccountId)
  }

  beforeEach(() => jest.clearAllMocks())

  it("returns Bridge's customer wording, never the developer one", async () => {
    getCustomer.mockResolvedValueOnce({
      status: "rejected",
      rejection_reasons: [
        {
          reason: "Incorrect ID type selected",
          developer_reason: "internal detail",
          created_at: null,
        },
      ],
    })

    expect(await reasonsFor({ bridgeCustomerId: "cust-1" })).toEqual([
      "Incorrect ID type selected",
    ])
  })

  it("returns null when Bridge no longer rejects the customer", async () => {
    getCustomer.mockResolvedValueOnce({
      status: "active",
      rejection_reasons: [{ reason: "Old reason" }],
    })

    expect(await reasonsFor({ bridgeCustomerId: "cust-1" })).toBeNull()
  })

  it("returns null without asking Bridge when the account has no customer", async () => {
    expect(await reasonsFor({ bridgeCustomerId: undefined })).toBeNull()
    expect(getCustomer).not.toHaveBeenCalled()
  })

  it("returns the error when Bridge cannot be read", async () => {
    getCustomer.mockRejectedValueOnce(new Error("timeout"))

    expect(await reasonsFor({ bridgeCustomerId: "cust-1" })).toBeInstanceOf(Error)
  })
})

describe("Bridge operations on an account that is not active", () => {
  const locked = { ...mockAccount, status: "locked" }

  beforeEach(() => {
    jest.clearAllMocks()
    ;(AccountsRepository as jest.Mock).mockReturnValue({
      findById: jest.fn().mockResolvedValue(locked),
      updateBridgeFields: jest.fn(),
    })
  })

  it.each([
    [
      "initiateKyc",
      () =>
        BridgeService.initiateKyc({ accountId: ACCOUNT_ID as AccountId, full_name: "A" }),
    ],
    ["getKycStatus", () => BridgeService.getKycStatus(ACCOUNT_ID as AccountId)],
    [
      "createVirtualAccount",
      () => BridgeService.createVirtualAccount(ACCOUNT_ID as AccountId),
    ],
    [
      "getExternalAccounts",
      () => BridgeService.getExternalAccounts(ACCOUNT_ID as AccountId),
    ],
    ["getWithdrawals", () => BridgeService.getWithdrawals(ACCOUNT_ID as AccountId)],
  ])("%s is refused for a locked account and never reaches Bridge", async (_, call) => {
    const result = await call()

    expect(result).toBeInstanceOf(InactiveAccountError)
    expect(BridgeClient.createKycLink).not.toHaveBeenCalled()
    expect(BridgeClient.getCustomer).not.toHaveBeenCalled()
    expect(BridgeClient.createVirtualAccount).not.toHaveBeenCalled()
  })
})

describe("Bridge operations on an account below level one", () => {
  it.each([
    ["level zero", 0],
    ["no stored level", undefined],
  ])("are refused with %s", async (_, level) => {
    ;(AccountsRepository as jest.Mock).mockReturnValue({
      findById: jest.fn().mockResolvedValue({ ...mockAccount, level }),
    })

    expect(await BridgeService.getKycStatus(ACCOUNT_ID as AccountId)).toBeInstanceOf(
      BridgeAccountLevelError,
    )
  })
})

describe("createVirtualAccount — ETH-USDT Cash Wallet provisioning (ENG-296)", () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it("ENG-296 AC1+AC2+AC3: provisions USDT cash wallet, flips default off USD, persists Ibex ETH receive address, creates Bridge VA", async () => {
    const usdtWallet = makeWallet(USDT_WALLET_ID, "USDT")
    const accountWithoutUsdt = {
      ...mockAccount,
      defaultWalletId: "legacy-usd-wallet-id",
      bridgeEthereumAddress: undefined,
    }

    const accountsRepo = {
      findById: jest.fn().mockResolvedValue(accountWithoutUsdt),
      update: jest.fn().mockResolvedValue({
        ...accountWithoutUsdt,
        defaultWalletId: USDT_WALLET_ID,
      }),
      updateBridgeFields: jest.fn().mockResolvedValue({
        ...accountWithoutUsdt,
        defaultWalletId: USDT_WALLET_ID,
        bridgeEthereumAddress: ETHEREUM_ADDRESS,
      }),
    }
    ;(AccountsRepository as jest.Mock).mockReturnValue(accountsRepo)
    ;(WalletsRepository as jest.Mock).mockReturnValue({
      listByAccountId: jest
        .fn()
        .mockResolvedValue([makeWallet("legacy-usd-wallet-id", "USD")]),
      persistNew: jest.fn().mockResolvedValue(usdtWallet),
    })
    ;(BridgeAccountsRepo.findVirtualAccountByAccountId as jest.Mock).mockResolvedValue(
      new RepositoryError("not found"),
    )
    ;(IbexClient.getEthereumUsdtOption as jest.Mock).mockResolvedValue({
      id: "eth-usdt-option",
      currency: "USDT",
      network: "ethereum",
      name: "Ethereum USDT",
    })
    ;(IbexClient.createCryptoReceiveInfo as jest.Mock).mockResolvedValue({
      id: RECEIVE_INFO_ID,
      wallet_id: USDT_WALLET_ID,
      option_id: "eth-usdt-option",
      data: { address: ETHEREUM_ADDRESS },
      currency: "USDT",
      network: "ethereum",
      created_at: "2026-05-09T00:00:00Z",
    })
    ;(BridgeClient.createVirtualAccount as jest.Mock).mockResolvedValue(
      mockVirtualAccount,
    )
    ;(BridgeAccountsRepo.createVirtualAccount as jest.Mock).mockResolvedValue({
      bridgeVirtualAccountId: VIRTUAL_ACCOUNT_ID,
    })

    await BridgeService.createVirtualAccount(ACCOUNT_ID)

    expect(WalletsRepository().persistNew).toHaveBeenCalledWith({
      accountId: ACCOUNT_ID,
      type: "checking",
      currency: "USDT",
    })
    expect(AccountsRepository().update).toHaveBeenCalledWith(
      expect.objectContaining({ defaultWalletId: USDT_WALLET_ID }),
    )
    expect(IbexClient.createCryptoReceiveInfo).toHaveBeenCalledWith(
      USDT_WALLET_ID,
      expect.objectContaining({ network: "ethereum", currency: "USDT" }),
    )
    expect(accountsRepo.updateBridgeFields).toHaveBeenCalledWith(
      ACCOUNT_ID,
      expect.objectContaining({ bridgeEthereumAddress: ETHEREUM_ADDRESS }),
    )
    expect(BridgeClient.createVirtualAccount).toHaveBeenCalledWith(
      CUSTOMER_ID,
      expect.objectContaining({
        destination: expect.objectContaining({
          currency: "usdt",
          payment_rail: "ethereum",
          address: ETHEREUM_ADDRESS,
        }),
      }),
      expect.any(String),
    )
  })

  it("ENG-296 AC1+AC3: reuses existing USDT cash wallet and stored Ethereum address (no extra Ibex receive-info call)", async () => {
    const usdtWallet = makeWallet(USDT_WALLET_ID, "USDT")
    const accountWithUsdtDefault = {
      ...mockAccount,
      defaultWalletId: USDT_WALLET_ID,
      bridgeEthereumAddress: ETHEREUM_ADDRESS,
    }

    ;(AccountsRepository as jest.Mock).mockReturnValue({
      findById: jest.fn().mockResolvedValue(accountWithUsdtDefault),
      update: jest.fn(),
      updateBridgeFields: jest.fn(),
    })
    ;(WalletsRepository as jest.Mock).mockReturnValue({
      listByAccountId: jest.fn().mockResolvedValue([usdtWallet]),
      persistNew: jest.fn(),
    })
    ;(BridgeAccountsRepo.findVirtualAccountByAccountId as jest.Mock).mockResolvedValue(
      new RepositoryError("not found"),
    )
    ;(BridgeClient.createVirtualAccount as jest.Mock).mockResolvedValue(
      mockVirtualAccount,
    )
    ;(BridgeAccountsRepo.createVirtualAccount as jest.Mock).mockResolvedValue({
      bridgeVirtualAccountId: VIRTUAL_ACCOUNT_ID,
    })

    await BridgeService.createVirtualAccount(ACCOUNT_ID)

    expect(WalletsRepository().persistNew).not.toHaveBeenCalled()
    expect(AccountsRepository().update).not.toHaveBeenCalled()
    expect(IbexClient.createCryptoReceiveInfo).not.toHaveBeenCalled()
    expect(BridgeClient.createVirtualAccount).toHaveBeenCalledWith(
      CUSTOMER_ID,
      expect.objectContaining({
        destination: expect.objectContaining({ address: ETHEREUM_ADDRESS }),
      }),
      expect.any(String),
    )
  })

  it("ENG-296 AC3 (idempotent): existing VA returns stored bank details without wallet or Ibex side effects", async () => {
    const existingVaRecord = {
      bridgeVirtualAccountId: VIRTUAL_ACCOUNT_ID,
      bankName: "Existing Bank",
      routingNumber: "021000021",
      accountNumber: "000111222",
      accountNumberLast4: "0222",
    }

    ;(AccountsRepository as jest.Mock).mockReturnValue({
      findById: jest.fn().mockResolvedValue(mockAccount),
      update: jest.fn(),
      updateBridgeFields: jest.fn(),
    })
    ;(WalletsRepository as jest.Mock).mockReturnValue({
      listByAccountId: jest.fn(),
      persistNew: jest.fn(),
    })
    ;(BridgeAccountsRepo.findVirtualAccountByAccountId as jest.Mock).mockResolvedValue(
      existingVaRecord,
    )

    const result = await BridgeService.createVirtualAccount(ACCOUNT_ID)

    expect(result).toEqual(
      expect.objectContaining({
        virtualAccountId: VIRTUAL_ACCOUNT_ID,
        bankName: "Existing Bank",
        routingNumber: "021000021",
        accountNumber: "000111222",
        accountNumberLast4: "0222",
      }),
    )
    expect(WalletsRepository().listByAccountId).not.toHaveBeenCalled()
    expect(WalletsRepository().persistNew).not.toHaveBeenCalled()
    expect(AccountsRepository().update).not.toHaveBeenCalled()
    expect(IbexClient.getEthereumUsdtOption).not.toHaveBeenCalled()
    expect(IbexClient.createCryptoReceiveInfo).not.toHaveBeenCalled()
    expect(BridgeClient.createVirtualAccount).not.toHaveBeenCalled()
  })
})

describe("createExternalAccount", () => {
  beforeEach(() => {
    jest.clearAllMocks()
    setupGuards()
    ;(BridgeClient.createExternalAccount as jest.Mock).mockResolvedValue({
      ...mockBridgeExternalAccount,
      account_number_last_4: "4321",
    })
  })

  const createExternalAccountInput = {
    account_owner_name: "Dread",
    address: {
      street_line_1: "1 Test St",
      city: "San Francisco",
      country: "US",
      state: "CA",
      postal_code: "94105",
    },
    account_type: "us",
    currency: "usd",
    account: {
      account_number: "123456789012",
      routing_number: "021000021",
      checking_or_savings: "checking" as const,
    },
    bank_name: "Test Bank",
  }

  it("returns a local persistence error instead of reporting a linked account", async () => {
    const persistError = new RepositoryError("mongo unavailable")
    ;(BridgeAccountsRepo.createExternalAccount as jest.Mock).mockResolvedValue(
      persistError,
    )

    const result = await BridgeService.createExternalAccount(
      ACCOUNT_ID,
      createExternalAccountInput,
    )

    expect(result).toBe(persistError)
    expect(BridgeAccountsRepo.createExternalAccount).toHaveBeenCalledWith({
      accountId: ACCOUNT_ID as string,
      bridgeExternalAccountId: EXTERNAL_ACCOUNT_ID,
      bankName: "Test Bank",
      accountNumberLast4: "4321",
      status: "verified",
    })
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// requestWithdrawal
// Step 1 of the split flow: validates everything and writes a pending MongoDB
// record — does NOT call the Bridge API.
// ─────────────────────────────────────────────────────────────────────────────

describe("requestWithdrawal", () => {
  beforeEach(() => {
    jest.clearAllMocks()
    setupGuards()
    const { resolveWithdrawalCustomerFeeEstimate } = jest.requireMock(
      "@services/bridge/withdrawal-fees",
    )
    resolveWithdrawalCustomerFeeEstimate.mockResolvedValue(MOCK_WITHDRAWAL_FEE_ESTIMATE)
    ;(
      BridgeAccountsRepo.findPendingWithdrawalWithoutTransfer as jest.Mock
    ).mockResolvedValue(null)
    ;(BridgeAccountsRepo.createWithdrawal as jest.Mock).mockResolvedValue(
      makeRow(WITHDRAWAL_ID),
    )
  })

  it("creates a pending withdrawal record and returns the full result", async () => {
    const result = await BridgeService.requestWithdrawal(
      ACCOUNT_ID,
      AMOUNT,
      EXTERNAL_ACCOUNT_ID,
    )

    expect(BridgeAccountsRepo.createWithdrawal).toHaveBeenCalledWith({
      accountId: ACCOUNT_ID as string,
      amount: AMOUNT,
      currency: "usdt",
      externalAccountId: EXTERNAL_ACCOUNT_ID,
      flashFeePercent: "2",
      flashFee: "1.00",
      estimatedBridgeFeePercent: "0.6",
      estimatedBridgeFee: "0.30",
      estimatedGasBuffer: "1.00",
      estimatedCustomerFee: "2.30",
      status: "pending",
    })
    expect(expectSuccess(result)).toMatchObject({
      id: WITHDRAWAL_ID,
      amount: AMOUNT,
      currency: "usdt",
      externalAccountId: EXTERNAL_ACCOUNT_ID,
      status: "pending",
      flashFeePercent: "2",
      flashFee: "1.00",
      estimatedBridgeFeePercent: "0.6",
      estimatedBridgeFee: "0.30",
      estimatedGasBuffer: "1.00",
      estimatedCustomerFee: "2.30",
      flashFeeIsEstimate: true,
      subtotalAmount: "47.70",
      finalAmount: "47.70",
      createdAt: expect.any(String),
    })
  })

  it("syncs Bridge external accounts before accepting a withdrawal request", async () => {
    await BridgeService.requestWithdrawal(ACCOUNT_ID, AMOUNT, EXTERNAL_ACCOUNT_ID)

    expect(BridgeClient.listExternalAccounts).toHaveBeenCalledWith(CUSTOMER_ID)
    expect(BridgeAccountsRepo.createExternalAccount).toHaveBeenCalledWith({
      accountId: ACCOUNT_ID as string,
      bridgeExternalAccountId: EXTERNAL_ACCOUNT_ID,
      bankName: "Test Bank",
      accountNumberLast4: "1111",
      status: "verified",
    })
    expect(BridgeAccountsRepo.markExternalAccountsMissingFromBridge).toHaveBeenCalledWith(
      ACCOUNT_ID as string,
      [EXTERNAL_ACCOUNT_ID],
    )
  })

  it("rejects a withdrawal when Bridge no longer lists the selected external account", async () => {
    ;(BridgeClient.listExternalAccounts as jest.Mock).mockResolvedValue({
      data: [{ ...mockBridgeExternalAccount, id: "bridge-current-account-002" }],
      has_more: false,
    })
    ;(BridgeAccountsRepo.findExternalAccountsByAccountId as jest.Mock).mockResolvedValue([
      {
        bridgeExternalAccountId: EXTERNAL_ACCOUNT_ID,
        bankName: "Deleted Bank",
        accountNumberLast4: "1111",
        status: "verified",
      },
      {
        bridgeExternalAccountId: "bridge-current-account-002",
        bankName: "Current Bank",
        accountNumberLast4: "2222",
        status: "verified",
      },
    ])

    const result = await BridgeService.requestWithdrawal(
      ACCOUNT_ID,
      AMOUNT,
      EXTERNAL_ACCOUNT_ID,
    )

    expect(result).toBeInstanceOf(Error)
    expect((result as Error).message).toBe("External account not found for this account")
    expect(BridgeAccountsRepo.createWithdrawal).not.toHaveBeenCalled()
  })

  it("never creates a Bridge transfer", async () => {
    await BridgeService.requestWithdrawal(ACCOUNT_ID, AMOUNT, EXTERNAL_ACCOUNT_ID)
    expect(BridgeClient.createTransfer).not.toHaveBeenCalled()
  })

  it("reuses an existing pending withdrawal for the same account, amount, and external account", async () => {
    const existingRow = makeRow("withdrawal-existing-001", {
      estimatedBridgeFeePercent: undefined,
      estimatedBridgeFee: undefined,
      estimatedGasBuffer: undefined,
      estimatedCustomerFee: undefined,
    })
    ;(
      BridgeAccountsRepo.findPendingWithdrawalWithoutTransfer as jest.Mock
    ).mockResolvedValue(existingRow)
    ;(BridgeAccountsRepo.updateWithdrawalFeeEstimates as jest.Mock).mockResolvedValue(
      makeRow("withdrawal-existing-001"),
    )

    const result = await BridgeService.requestWithdrawal(
      ACCOUNT_ID,
      AMOUNT,
      EXTERNAL_ACCOUNT_ID,
    )

    expect(BridgeAccountsRepo.createWithdrawal).not.toHaveBeenCalled()
    expect(BridgeAccountsRepo.updateWithdrawalFeeEstimates).toHaveBeenCalledWith(
      "withdrawal-existing-001",
      MOCK_WITHDRAWAL_FEE_ESTIMATE,
    )
    expect(expectSuccess(result)).toMatchObject({
      id: "withdrawal-existing-001",
      status: "pending",
      estimatedBridgeFeePercent: "0.6",
      estimatedBridgeFee: "0.30",
      estimatedGasBuffer: "1.00",
      estimatedCustomerFee: "2.30",
      subtotalAmount: "47.70",
      finalAmount: "47.70",
    })
  })

  it("returns an error when the external account does not belong to the caller (CRIT-2)", async () => {
    ;(BridgeAccountsRepo.findExternalAccountsByAccountId as jest.Mock).mockResolvedValue([
      { bridgeExternalAccountId: "somebody-elses-account", status: "verified" },
    ])

    const result = await BridgeService.requestWithdrawal(
      ACCOUNT_ID,
      AMOUNT,
      EXTERNAL_ACCOUNT_ID,
    )

    expect(result).toBeInstanceOf(Error)
    expect(BridgeAccountsRepo.createWithdrawal).not.toHaveBeenCalled()
  })

  it("returns an error when the external account is not yet verified", async () => {
    ;(BridgeAccountsRepo.findExternalAccountsByAccountId as jest.Mock).mockResolvedValue([
      { bridgeExternalAccountId: EXTERNAL_ACCOUNT_ID, status: "pending" },
    ])

    const result = await BridgeService.requestWithdrawal(
      ACCOUNT_ID,
      AMOUNT,
      EXTERNAL_ACCOUNT_ID,
    )

    expect(result).toBeInstanceOf(Error)
    expect(BridgeAccountsRepo.createWithdrawal).not.toHaveBeenCalled()
  })

  it("returns BridgeInsufficientFundsError when USDT balance is below the requested amount", async () => {
    ;(getBalanceForWallet as jest.Mock).mockImplementation(() =>
      Promise.resolve(getUSDTAmount(5)),
    )

    const result = await BridgeService.requestWithdrawal(
      ACCOUNT_ID,
      AMOUNT,
      EXTERNAL_ACCOUNT_ID,
    )

    expect(result).toMatchObject({
      name: "BridgeInsufficientFundsError",
      message: expect.stringContaining("Insufficient USDT balance"),
    })
    expect(BridgeAccountsRepo.createWithdrawal).not.toHaveBeenCalled()
  })

  it("rejects withdrawals whose estimated fees consume the full amount", async () => {
    const { resolveWithdrawalCustomerFeeEstimate } = jest.requireMock(
      "@services/bridge/withdrawal-fees",
    )
    resolveWithdrawalCustomerFeeEstimate.mockResolvedValue({
      ...MOCK_WITHDRAWAL_FEE_ESTIMATE,
      estimatedCustomerFee: AMOUNT,
    })

    const result = await BridgeService.requestWithdrawal(
      ACCOUNT_ID,
      AMOUNT,
      EXTERNAL_ACCOUNT_ID,
    )

    const { BridgeWithdrawalNetAmountTooLowError } = jest.requireActual(
      "@services/bridge/errors",
    )
    expect(result).toBeInstanceOf(BridgeWithdrawalNetAmountTooLowError)
    expect(BridgeAccountsRepo.findPendingWithdrawalWithoutTransfer).not.toHaveBeenCalled()
    expect(BridgeAccountsRepo.createWithdrawal).not.toHaveBeenCalled()
  })

  it("returns BridgeCustomerNotFoundError when account has no Bridge customer ID", async () => {
    ;(AccountsRepository as jest.Mock).mockReturnValue({
      findById: jest
        .fn()
        .mockResolvedValue({ ...mockAccount, bridgeCustomerId: undefined }),
    })

    const result = await BridgeService.requestWithdrawal(
      ACCOUNT_ID,
      AMOUNT,
      EXTERNAL_ACCOUNT_ID,
    )

    const { BridgeCustomerNotFoundError } = jest.requireActual("@services/bridge/errors")
    expect(result).toBeInstanceOf(BridgeCustomerNotFoundError)
  })

  it("rejects withdrawal requests when live Bridge KYC status is offboarded", async () => {
    ;(BridgeClient.getCustomer as jest.Mock).mockResolvedValueOnce({
      status: "offboarded",
    })

    const result = await BridgeService.requestWithdrawal(
      ACCOUNT_ID,
      AMOUNT,
      EXTERNAL_ACCOUNT_ID,
    )

    const { BridgeKycOffboardedError } = jest.requireActual("@services/bridge/errors")
    expect(result).toBeInstanceOf(BridgeKycOffboardedError)
    expect(BridgeAccountsRepo.createWithdrawal).not.toHaveBeenCalled()
    expect(BridgeClient.listExternalAccounts).not.toHaveBeenCalled()
  })

  it("rejects withdrawal requests when live Bridge KYC status is not approved", async () => {
    ;(BridgeClient.getCustomer as jest.Mock).mockResolvedValueOnce({
      status: "paused",
    })

    const result = await BridgeService.requestWithdrawal(
      ACCOUNT_ID,
      AMOUNT,
      EXTERNAL_ACCOUNT_ID,
    )

    const { BridgeKycPendingError } = jest.requireActual("@services/bridge/errors")
    expect(result).toBeInstanceOf(BridgeKycPendingError)
    expect(BridgeAccountsRepo.createWithdrawal).not.toHaveBeenCalled()
    expect(BridgeClient.listExternalAccounts).not.toHaveBeenCalled()
  })

  // ENG-889: a hold outlives Bridge's own status. Bridge may set the customer
  // active again while ops are still reviewing; the offramp must stay shut.
  it("refuses a withdrawal request under a cash-out hold even when Bridge says active", async () => {
    ;(AccountsRepository as jest.Mock).mockReturnValue({
      findById: jest.fn().mockResolvedValue({ ...mockAccount, cashoutHold: HOLD }),
    })
    ;(BridgeClient.getCustomer as jest.Mock).mockResolvedValue({ status: "active" })

    const result = await BridgeService.requestWithdrawal(
      ACCOUNT_ID,
      AMOUNT,
      EXTERNAL_ACCOUNT_ID,
    )

    expect(result).toBeInstanceOf(AccountCashoutHeldError)
    expect(BridgeAccountsRepo.createWithdrawal).not.toHaveBeenCalled()
    expect(BridgeClient.createTransfer).not.toHaveBeenCalled()
  })

  it("returns an error when account has no Ethereum address", async () => {
    ;(AccountsRepository as jest.Mock).mockReturnValue({
      findById: jest.fn().mockResolvedValue({
        ...mockAccount,
        bridgeEthereumAddress: undefined,
      }),
    })

    const result = await BridgeService.requestWithdrawal(
      ACCOUNT_ID,
      AMOUNT,
      EXTERNAL_ACCOUNT_ID,
    )

    expect(result).toBeInstanceOf(Error)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// getExternalAccounts
// Bridge is the source of truth so Dashboard-deleted banks cannot remain selectable.
// ─────────────────────────────────────────────────────────────────────────────

describe("getExternalAccounts", () => {
  beforeEach(() => {
    jest.clearAllMocks()
    setupGuards()
  })

  it("syncs from Bridge and returns only external accounts that Bridge still lists", async () => {
    ;(BridgeAccountsRepo.findExternalAccountsByAccountId as jest.Mock).mockResolvedValue([
      {
        bridgeExternalAccountId: STALE_EXTERNAL_ACCOUNT_ID,
        bankName: "Deleted Bank",
        accountNumberLast4: "9999",
        status: "verified",
        isDefault: false,
      },
      {
        bridgeExternalAccountId: EXTERNAL_ACCOUNT_ID,
        bankName: "Test Bank",
        accountNumberLast4: "1111",
        status: "verified",
        isDefault: true,
      },
    ])

    const result = await BridgeService.getExternalAccounts(ACCOUNT_ID)

    expect(BridgeClient.listExternalAccounts).toHaveBeenCalledWith(CUSTOMER_ID)
    expect(BridgeAccountsRepo.markExternalAccountsMissingFromBridge).toHaveBeenCalledWith(
      ACCOUNT_ID as string,
      [EXTERNAL_ACCOUNT_ID],
    )
    expect(expectSuccess(result)).toEqual([
      {
        bridgeExternalAccountId: EXTERNAL_ACCOUNT_ID,
        bankName: "Test Bank",
        accountNumberLast4: "1111",
        status: "verified",
        isDefault: true,
      },
    ])
  })
})

describe("setDefaultExternalAccount", () => {
  beforeEach(() => {
    jest.clearAllMocks()
    setupGuards()
    ;(BridgeAccountsRepo.setDefaultExternalAccount as jest.Mock).mockResolvedValue({
      bridgeExternalAccountId: EXTERNAL_ACCOUNT_ID,
      bankName: "Test Bank",
      accountNumberLast4: "1111",
      status: "verified",
      isDefault: true,
    })
  })

  it("syncs with Bridge before setting the default account", async () => {
    const result = await BridgeService.setDefaultExternalAccount(
      ACCOUNT_ID,
      EXTERNAL_ACCOUNT_ID,
    )

    expect(BridgeClient.listExternalAccounts).toHaveBeenCalledWith(CUSTOMER_ID)
    expect(BridgeAccountsRepo.setDefaultExternalAccount).toHaveBeenCalledWith(
      ACCOUNT_ID as string,
      EXTERNAL_ACCOUNT_ID,
    )
    expect(expectSuccess(result).isDefault).toBe(true)
  })
})

describe("deleteExternalAccount", () => {
  beforeEach(() => {
    jest.clearAllMocks()
    setupGuards()
    ;(BridgeAccountsRepo.deleteExternalAccount as jest.Mock).mockResolvedValue({
      bridgeExternalAccountId: EXTERNAL_ACCOUNT_ID,
      bankName: "Test Bank",
      accountNumberLast4: "1111",
      status: "failed",
      isDefault: false,
    })
  })

  it("deletes through Bridge before marking the local account failed", async () => {
    const result = await BridgeService.deleteExternalAccount(
      ACCOUNT_ID,
      EXTERNAL_ACCOUNT_ID,
    )

    expect(BridgeClient.listExternalAccounts).toHaveBeenCalledWith(CUSTOMER_ID)
    expect(BridgeClient.deleteExternalAccount).toHaveBeenCalledWith(
      CUSTOMER_ID,
      EXTERNAL_ACCOUNT_ID,
    )
    expect(BridgeAccountsRepo.deleteExternalAccount).toHaveBeenCalledWith(
      ACCOUNT_ID as string,
      EXTERNAL_ACCOUNT_ID,
    )
    expect(expectSuccess(result).status).toBe("failed")
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// initiateWithdrawal (refactored)
// Step 2A: fetches the pending record by ID, re-checks balance, calls Bridge.
// ─────────────────────────────────────────────────────────────────────────────

describe("initiateWithdrawal — takes withdrawalId (step 2A)", () => {
  beforeEach(() => {
    jest.clearAllMocks()
    setupGuards()
    ;(BridgeAccountsRepo.findWithdrawalById as jest.Mock).mockResolvedValue(
      makeRow(WITHDRAWAL_ID),
    )
  })

  it("fetches the pending withdrawal from MongoDB before calling Bridge", async () => {
    await BridgeService.initiateWithdrawal(ACCOUNT_ID, WITHDRAWAL_ID)

    expect(BridgeAccountsRepo.findWithdrawalById).toHaveBeenCalledWith(WITHDRAWAL_ID)
  })

  it("never calls createWithdrawal — the row already exists from requestWithdrawal", async () => {
    await BridgeService.initiateWithdrawal(ACCOUNT_ID, WITHDRAWAL_ID)

    expect(BridgeAccountsRepo.createWithdrawal).not.toHaveBeenCalled()
  })

  it("uses the idempotency key derived from the withdrawalId", async () => {
    await BridgeService.initiateWithdrawal(ACCOUNT_ID, WITHDRAWAL_ID)

    const expectedKey = deriveWithdrawalIdempotencyKey(WITHDRAWAL_ID)
    expect(BridgeClient.createTransfer).toHaveBeenCalledWith(
      CUSTOMER_ID,
      expect.any(Object),
      expectedKey,
    )
  })

  it("does not send crypto again when the withdrawal already has an IBEX payout", async () => {
    ;(BridgeAccountsRepo.findWithdrawalById as jest.Mock).mockResolvedValue(
      makeRow(WITHDRAWAL_ID, {
        status: "usdt_sent",
        bridgeTransferId: TRANSFER_ID,
        ibexPayoutId: IBEX_PAYOUT_ID,
      }),
    )

    const result = await BridgeService.initiateWithdrawal(ACCOUNT_ID, WITHDRAWAL_ID)

    const { BridgeWithdrawalAlreadyInitiatedError } = jest.requireActual(
      "@services/bridge/errors",
    )
    expect(result).toBeInstanceOf(BridgeWithdrawalAlreadyInitiatedError)
    expect(BridgeClient.createTransfer).not.toHaveBeenCalled()
    expect(IbexClient.sendCrypto).not.toHaveBeenCalled()
    expect(IbexClient.sendOnchain).not.toHaveBeenCalled()
  })

  it("creates a Bridge transfer that asks Bridge for source deposit instructions", async () => {
    await BridgeService.initiateWithdrawal(ACCOUNT_ID, WITHDRAWAL_ID)

    expect(BridgeClient.createTransfer).toHaveBeenCalledWith(
      CUSTOMER_ID,
      expect.objectContaining({
        amount: AMOUNT,
        developer_fee: "1.00",
        source: {
          payment_rail: "ethereum",
          currency: "usdt",
        },
        features: expect.objectContaining({
          allow_any_from_address: true,
        }),
      }),
      deriveWithdrawalIdempotencyKey(WITHDRAWAL_ID),
    )
  })

  it("rejects initiation when live Bridge KYC status is rejected", async () => {
    ;(BridgeClient.getCustomer as jest.Mock).mockResolvedValueOnce({
      status: "rejected",
    })

    const result = await BridgeService.initiateWithdrawal(ACCOUNT_ID, WITHDRAWAL_ID)

    const { BridgeKycRejectedError } = jest.requireActual("@services/bridge/errors")
    expect(result).toBeInstanceOf(BridgeKycRejectedError)
    expect(BridgeAccountsRepo.findWithdrawalById).not.toHaveBeenCalled()
    expect(BridgeClient.createTransfer).not.toHaveBeenCalled()
    expect(IbexClient.sendCrypto).not.toHaveBeenCalled()
  })

  it("sends a fixed developer_fee instead of developer_fee_percent for offramps", async () => {
    await BridgeService.initiateWithdrawal(ACCOUNT_ID, WITHDRAWAL_ID)

    const transferPayload = (BridgeClient.createTransfer as jest.Mock).mock.calls[0][1]
    expect(transferPayload.developer_fee).toBe("1.00")
    expect(transferPayload).not.toHaveProperty("developer_fee_percent")
  })

  it("re-caps a fee quoted before the $100 cap existed", async () => {
    ;(BridgeAccountsRepo.findWithdrawalById as jest.Mock).mockResolvedValue(
      makeRow(WITHDRAWAL_ID, { flashFee: "400.00" }),
    )

    await BridgeService.initiateWithdrawal(ACCOUNT_ID, WITHDRAWAL_ID)

    const transferPayload = (BridgeClient.createTransfer as jest.Mock).mock.calls[0][1]
    expect(transferPayload.developer_fee).toBe("100.00")
  })

  it("revalidates the pending withdrawal external account against Bridge before creating a transfer", async () => {
    ;(BridgeClient.listExternalAccounts as jest.Mock).mockResolvedValue({
      data: [{ ...mockBridgeExternalAccount, id: "bridge-current-account-002" }],
      has_more: false,
    })
    ;(BridgeAccountsRepo.findExternalAccountsByAccountId as jest.Mock).mockResolvedValue([
      {
        bridgeExternalAccountId: EXTERNAL_ACCOUNT_ID,
        bankName: "Deleted Bank",
        accountNumberLast4: "1111",
        status: "verified",
      },
      {
        bridgeExternalAccountId: "bridge-current-account-002",
        bankName: "Current Bank",
        accountNumberLast4: "2222",
        status: "verified",
      },
    ])

    const result = await BridgeService.initiateWithdrawal(ACCOUNT_ID, WITHDRAWAL_ID)

    expect(result).toBeInstanceOf(Error)
    expect((result as Error).message).toBe("External account not found")
    expect(BridgeClient.createTransfer).not.toHaveBeenCalled()
    expect(IbexClient.sendCrypto).not.toHaveBeenCalled()
    expect(IbexClient.sendOnchain).not.toHaveBeenCalled()
  })

  it("pays nothing from a wallet the caller does not own", async () => {
    mockHasPermissions.mockResolvedValueOnce(false)

    const result = await BridgeService.initiateWithdrawal(ACCOUNT_ID, WITHDRAWAL_ID)

    expect(mockHasPermissions).toHaveBeenCalledWith(ACCOUNT_ID, USDT_WALLET_ID)
    expect(result).toBeInstanceOf(Error)
    expect(BridgeClient.createTransfer).not.toHaveBeenCalled()
    expect(IbexClient.sendCrypto).not.toHaveBeenCalled()
  })

  it("does not send USDT when Bridge omits source deposit instructions", async () => {
    ;(BridgeClient.createTransfer as jest.Mock).mockResolvedValue({
      ...mockTransfer,
      source_deposit_instructions: undefined,
    })

    const result = await BridgeService.initiateWithdrawal(ACCOUNT_ID, WITHDRAWAL_ID)

    const { BridgeDepositInstructionsMissingError } = jest.requireActual(
      "@services/bridge/errors",
    )
    expect(result).toBeInstanceOf(BridgeDepositInstructionsMissingError)
    expect(BridgeAccountsRepo.updateWithdrawalTransferId).not.toHaveBeenCalled()
    expect(IbexClient.sendCrypto).not.toHaveBeenCalled()
    expect(IbexClient.sendOnchain).not.toHaveBeenCalled()
  })

  it("creates an IBEX crypto send info for Bridge's deposit address before sending", async () => {
    await BridgeService.initiateWithdrawal(ACCOUNT_ID, WITHDRAWAL_ID)

    expect(IbexClient.getCryptoSendRequirements).toHaveBeenCalledWith({
      network: "ethereum",
      currencyId: 29,
    })
    expect(IbexClient.createCryptoSendInfo).toHaveBeenCalledWith({
      name: `bridge-withdrawal-${WITHDRAWAL_ID}`,
      requirementsId: IBEX_CRYPTO_SEND_REQUIREMENTS_ID,
      data: { address: BRIDGE_DEPOSIT_ADDRESS },
    })
  })

  it("sends the user's USDT wallet through IBEX crypto send info", async () => {
    await BridgeService.initiateWithdrawal(ACCOUNT_ID, WITHDRAWAL_ID)

    expect(IbexClient.sendCrypto).toHaveBeenCalledWith({
      accountId: USDT_WALLET_ID,
      cryptoSendInfosId: IBEX_CRYPTO_SEND_INFO_ID,
      amount: Number(AMOUNT),
    })
    expect(IbexClient.sendOnchain).not.toHaveBeenCalled()
  })

  it("updates the withdrawal record with Bridge and IBEX identifiers after the send", async () => {
    const result = await BridgeService.initiateWithdrawal(ACCOUNT_ID, WITHDRAWAL_ID)

    expect(BridgeAccountsRepo.updateWithdrawalTransferId).toHaveBeenCalledWith(
      WITHDRAWAL_ID,
      TRANSFER_ID,
      AMOUNT,
      "usd",
      BRIDGE_DEPOSIT_ADDRESS,
      {
        bridgeDeveloperFee: "1.00",
        bridgeExchangeFee: "0.10",
        subtotalAmount: "48.90",
        finalAmount: "48.90",
      },
    )
    expect(BridgeAccountsRepo.updateWithdrawalOnchainSend).toHaveBeenCalledWith(
      WITHDRAWAL_ID,
      IBEX_PAYOUT_ID,
      undefined,
    )
    expect(expectSuccess(result)).toMatchObject({
      status: "usdt_sent",
      bridgeTransferId: TRANSFER_ID,
      flashFeeIsEstimate: false,
      bridgeDeveloperFee: "1.00",
      bridgeExchangeFee: "0.10",
    })
  })

  it("preserves successful IBEX sends that do not expose a transaction id", async () => {
    ;(IbexClient.sendCrypto as jest.Mock).mockResolvedValue({
      status: "PENDING",
      accepted: true,
    })
    ;(BridgeAccountsRepo.updateWithdrawalOnchainSend as jest.Mock).mockResolvedValue({
      ...makeRow(WITHDRAWAL_ID),
      bridgeTransferId: TRANSFER_ID,
      bridgeDepositAddress: BRIDGE_DEPOSIT_ADDRESS,
      ibexPayoutId: undefined,
      status: "usdt_sent" as const,
    })

    const result = await BridgeService.initiateWithdrawal(ACCOUNT_ID, WITHDRAWAL_ID)

    expect(BridgeAccountsRepo.updateWithdrawalSendFailed).not.toHaveBeenCalled()
    expect(BridgeAccountsRepo.updateWithdrawalOnchainSend).toHaveBeenCalledWith(
      WITHDRAWAL_ID,
      undefined,
      undefined,
    )
    expect(expectSuccess(result)).toMatchObject({
      status: "usdt_sent",
      bridgeTransferId: TRANSFER_ID,
    })
  })

  it("marks the withdrawal send_failed when IBEX send fails after Bridge transfer creation", async () => {
    const ibexError = new Error("ibex unavailable")
    ;(IbexClient.sendCrypto as jest.Mock).mockResolvedValue(ibexError)
    ;(BridgeAccountsRepo.updateWithdrawalSendFailed as jest.Mock).mockResolvedValue({
      ...makeRow(WITHDRAWAL_ID),
      bridgeTransferId: TRANSFER_ID,
      status: "send_failed" as const,
      failureReason: ibexError.message,
    })

    const result = await BridgeService.initiateWithdrawal(ACCOUNT_ID, WITHDRAWAL_ID)

    expect(result).toBe(ibexError)
    expect(BridgeAccountsRepo.updateWithdrawalSendFailed).toHaveBeenCalledWith(
      WITHDRAWAL_ID,
      TRANSFER_ID,
      AMOUNT,
      "usd",
      BRIDGE_DEPOSIT_ADDRESS,
      ibexError.message,
    )
  })

  it("marks the withdrawal send_failed when IBEX send info creation fails", async () => {
    const ibexError = new Error("requirements unavailable")
    ;(IbexClient.getCryptoSendRequirements as jest.Mock).mockResolvedValue(ibexError)
    ;(BridgeAccountsRepo.updateWithdrawalSendFailed as jest.Mock).mockResolvedValue({
      ...makeRow(WITHDRAWAL_ID),
      bridgeTransferId: TRANSFER_ID,
      status: "send_failed" as const,
      failureReason: ibexError.message,
    })

    const result = await BridgeService.initiateWithdrawal(ACCOUNT_ID, WITHDRAWAL_ID)

    expect(result).toBe(ibexError)
    expect(IbexClient.createCryptoSendInfo).not.toHaveBeenCalled()
    expect(IbexClient.sendCrypto).not.toHaveBeenCalled()
    expect(BridgeAccountsRepo.updateWithdrawalSendFailed).toHaveBeenCalledWith(
      WITHDRAWAL_ID,
      TRANSFER_ID,
      AMOUNT,
      "usd",
      BRIDGE_DEPOSIT_ADDRESS,
      ibexError.message,
    )
  })

  it("returns BridgeWithdrawalNotFoundError when the withdrawal ID does not exist", async () => {
    ;(BridgeAccountsRepo.findWithdrawalById as jest.Mock).mockResolvedValue(
      new RepositoryError("Withdrawal not found"),
    )

    const result = await BridgeService.initiateWithdrawal(ACCOUNT_ID, WITHDRAWAL_ID)

    const { BridgeWithdrawalNotFoundError } = jest.requireActual(
      "@services/bridge/errors",
    )
    expect(result).toBeInstanceOf(BridgeWithdrawalNotFoundError)
    expect(BridgeClient.createTransfer).not.toHaveBeenCalled()
  })

  it("returns BridgeWithdrawalNotFoundError when the withdrawal belongs to a different account", async () => {
    ;(BridgeAccountsRepo.findWithdrawalById as jest.Mock).mockResolvedValue(
      makeRow(WITHDRAWAL_ID, { accountId: "different-account" }),
    )

    const result = await BridgeService.initiateWithdrawal(ACCOUNT_ID, WITHDRAWAL_ID)

    const { BridgeWithdrawalNotFoundError } = jest.requireActual(
      "@services/bridge/errors",
    )
    expect(result).toBeInstanceOf(BridgeWithdrawalNotFoundError)
    expect(BridgeClient.createTransfer).not.toHaveBeenCalled()
  })

  it("returns BridgeWithdrawalAlreadyInitiatedError when bridgeTransferId is already set", async () => {
    ;(BridgeAccountsRepo.findWithdrawalById as jest.Mock).mockResolvedValue(
      makeRow(WITHDRAWAL_ID, { bridgeTransferId: "already-submitted" }),
    )

    const result = await BridgeService.initiateWithdrawal(ACCOUNT_ID, WITHDRAWAL_ID)

    const { BridgeWithdrawalAlreadyInitiatedError } = jest.requireActual(
      "@services/bridge/errors",
    )
    expect(result).toBeInstanceOf(BridgeWithdrawalAlreadyInitiatedError)
    expect(BridgeClient.createTransfer).not.toHaveBeenCalled()
  })

  it("returns BridgeWithdrawalAlreadyInitiatedError when status is not pending", async () => {
    ;(BridgeAccountsRepo.findWithdrawalById as jest.Mock).mockResolvedValue(
      makeRow(WITHDRAWAL_ID, { status: "cancelled" }),
    )

    const result = await BridgeService.initiateWithdrawal(ACCOUNT_ID, WITHDRAWAL_ID)

    const { BridgeWithdrawalAlreadyInitiatedError } = jest.requireActual(
      "@services/bridge/errors",
    )
    expect(result).toBeInstanceOf(BridgeWithdrawalAlreadyInitiatedError)
    expect(BridgeClient.createTransfer).not.toHaveBeenCalled()
  })

  it("refuses to initiate under a cash-out hold even when Bridge says active (ENG-889)", async () => {
    ;(AccountsRepository as jest.Mock).mockReturnValue({
      findById: jest.fn().mockResolvedValue({ ...mockAccount, cashoutHold: HOLD }),
    })
    ;(BridgeClient.getCustomer as jest.Mock).mockResolvedValue({ status: "active" })

    const result = await BridgeService.initiateWithdrawal(ACCOUNT_ID, WITHDRAWAL_ID)

    expect(result).toBeInstanceOf(AccountCashoutHeldError)
    expect(BridgeClient.createTransfer).not.toHaveBeenCalled()
  })

  it("returns BridgeInsufficientFundsError when balance dropped between request and initiate", async () => {
    ;(getBalanceForWallet as jest.Mock).mockResolvedValue(getUSDTAmount(5)) // < AMOUNT=50

    const result = await BridgeService.initiateWithdrawal(ACCOUNT_ID, WITHDRAWAL_ID)

    const { BridgeInsufficientFundsError } = jest.requireActual("@services/bridge/errors")
    expect(result).toBeInstanceOf(BridgeInsufficientFundsError)
    expect(BridgeClient.createTransfer).not.toHaveBeenCalled()
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// cancelWithdrawalRequest
// Step 2B: marks the pending record "cancelled" and sends a push notification.
// Only allowed before the Bridge API has been called (no bridgeTransferId).
// ─────────────────────────────────────────────────────────────────────────────

describe("cancelWithdrawalRequest", () => {
  beforeEach(() => {
    jest.clearAllMocks()
    ;(AccountsRepository as jest.Mock).mockReturnValue({
      findById: jest.fn().mockResolvedValue(mockAccount),
    })
    ;(BridgeAccountsRepo.findWithdrawalById as jest.Mock).mockResolvedValue(
      makeRow(WITHDRAWAL_ID),
    )
    ;(BridgeAccountsRepo.cancelWithdrawal as jest.Mock).mockResolvedValue(
      makeRow(WITHDRAWAL_ID, { status: "cancelled" }),
    )
  })

  it("cancels the pending withdrawal and returns status cancelled", async () => {
    const result = await BridgeService.cancelWithdrawalRequest(ACCOUNT_ID, WITHDRAWAL_ID)

    expect(expectSuccess(result)).toMatchObject({
      status: "cancelled",
      id: WITHDRAWAL_ID,
      amount: AMOUNT,
    })
  })

  it("calls cancelWithdrawal with the correct accountId and withdrawalId", async () => {
    await BridgeService.cancelWithdrawalRequest(ACCOUNT_ID, WITHDRAWAL_ID)

    expect(BridgeAccountsRepo.cancelWithdrawal).toHaveBeenCalledWith(
      ACCOUNT_ID as string,
      WITHDRAWAL_ID,
    )
  })

  it("never calls the Bridge API", async () => {
    await BridgeService.cancelWithdrawalRequest(ACCOUNT_ID, WITHDRAWAL_ID)

    expect(BridgeClient.createTransfer).not.toHaveBeenCalled()
  })

  it("sends a cancelled push notification after a successful cancel", async () => {
    await BridgeService.cancelWithdrawalRequest(ACCOUNT_ID, WITHDRAWAL_ID)

    expect(sendBridgeWithdrawalNotificationBestEffort).toHaveBeenCalledWith({
      accountId: ACCOUNT_ID as string,
      amount: AMOUNT,
      currency: "usdt",
      outcome: "cancelled",
    })
  })

  it("returns BridgeWithdrawalNotFoundError when the withdrawal ID does not exist", async () => {
    ;(BridgeAccountsRepo.findWithdrawalById as jest.Mock).mockResolvedValue(
      new RepositoryError("Withdrawal not found"),
    )

    const result = await BridgeService.cancelWithdrawalRequest(ACCOUNT_ID, WITHDRAWAL_ID)

    const { BridgeWithdrawalNotFoundError } = jest.requireActual(
      "@services/bridge/errors",
    )
    expect(result).toBeInstanceOf(BridgeWithdrawalNotFoundError)
    expect(sendBridgeWithdrawalNotificationBestEffort).not.toHaveBeenCalled()
  })

  it("returns BridgeWithdrawalNotFoundError when the withdrawal belongs to a different account", async () => {
    ;(BridgeAccountsRepo.findWithdrawalById as jest.Mock).mockResolvedValue(
      makeRow(WITHDRAWAL_ID, { accountId: "different-account" }),
    )

    const result = await BridgeService.cancelWithdrawalRequest(ACCOUNT_ID, WITHDRAWAL_ID)

    const { BridgeWithdrawalNotFoundError } = jest.requireActual(
      "@services/bridge/errors",
    )
    expect(result).toBeInstanceOf(BridgeWithdrawalNotFoundError)
    expect(sendBridgeWithdrawalNotificationBestEffort).not.toHaveBeenCalled()
  })

  it("returns BridgeWithdrawalAlreadyInitiatedError when the transfer was already submitted to Bridge", async () => {
    ;(BridgeAccountsRepo.findWithdrawalById as jest.Mock).mockResolvedValue(
      makeRow(WITHDRAWAL_ID, { bridgeTransferId: "already-submitted-id" }),
    )

    const result = await BridgeService.cancelWithdrawalRequest(ACCOUNT_ID, WITHDRAWAL_ID)

    const { BridgeWithdrawalAlreadyInitiatedError } = jest.requireActual(
      "@services/bridge/errors",
    )
    expect(result).toBeInstanceOf(BridgeWithdrawalAlreadyInitiatedError)
    expect(BridgeAccountsRepo.cancelWithdrawal).not.toHaveBeenCalled()
    expect(sendBridgeWithdrawalNotificationBestEffort).not.toHaveBeenCalled()
  })

  it("does not send a notification when the repo cancelWithdrawal fails (e.g. race condition)", async () => {
    ;(BridgeAccountsRepo.cancelWithdrawal as jest.Mock).mockResolvedValue(
      new RepositoryError("Withdrawal not found or cannot be cancelled"),
    )

    const result = await BridgeService.cancelWithdrawalRequest(ACCOUNT_ID, WITHDRAWAL_ID)

    const { BridgeWithdrawalNotFoundError } = jest.requireActual(
      "@services/bridge/errors",
    )
    expect(result).toBeInstanceOf(BridgeWithdrawalNotFoundError)
    expect(sendBridgeWithdrawalNotificationBestEffort).not.toHaveBeenCalled()
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// withdrawal request → confirm/cancel flow
// Chains the three service steps to pin the contract promised by the PR.
// ─────────────────────────────────────────────────────────────────────────────

describe("withdrawal request → confirm/cancel flow", () => {
  beforeEach(() => {
    jest.clearAllMocks()
    setupGuards()
    const { resolveWithdrawalCustomerFeeEstimate } = jest.requireMock(
      "@services/bridge/withdrawal-fees",
    )
    resolveWithdrawalCustomerFeeEstimate.mockResolvedValue(MOCK_WITHDRAWAL_FEE_ESTIMATE)
    ;(
      BridgeAccountsRepo.findPendingWithdrawalWithoutTransfer as jest.Mock
    ).mockResolvedValue(null)
    ;(BridgeAccountsRepo.createWithdrawal as jest.Mock).mockResolvedValue(
      makeRow(WITHDRAWAL_ID),
    )
    ;(BridgeAccountsRepo.findWithdrawalById as jest.Mock).mockResolvedValue(
      makeRow(WITHDRAWAL_ID),
    )
    ;(BridgeAccountsRepo.cancelWithdrawal as jest.Mock).mockResolvedValue(
      makeRow(WITHDRAWAL_ID, { status: "cancelled" }),
    )
    ;(BridgeAccountsRepo.updateWithdrawalTransferId as jest.Mock).mockResolvedValue({
      ...makeRow(WITHDRAWAL_ID),
      bridgeTransferId: TRANSFER_ID,
      status: "submitted" as const,
      bridgeDeveloperFee: "1.00",
      bridgeExchangeFee: "0.10",
      subtotalAmount: "48.90",
      finalAmount: "48.90",
    })
  })

  it("request creates a pending row, then initiate submits it and records bridgeTransferId", async () => {
    const requested = await BridgeService.requestWithdrawal(
      ACCOUNT_ID,
      AMOUNT,
      EXTERNAL_ACCOUNT_ID,
    )
    const pending = expectSuccess(requested)
    expect(pending).toMatchObject({ status: "pending", id: WITHDRAWAL_ID })

    const initiated = expectSuccess(
      await BridgeService.initiateWithdrawal(ACCOUNT_ID, pending.id),
    )
    expect(initiated).toMatchObject({
      status: "usdt_sent",
      bridgeTransferId: TRANSFER_ID,
    })
    expect(BridgeClient.createTransfer).toHaveBeenCalledTimes(1)
    expect(BridgeAccountsRepo.updateWithdrawalTransferId).toHaveBeenCalledWith(
      WITHDRAWAL_ID,
      TRANSFER_ID,
      AMOUNT,
      "usd",
      BRIDGE_DEPOSIT_ADDRESS,
      {
        bridgeDeveloperFee: "1.00",
        bridgeExchangeFee: "0.10",
        subtotalAmount: "48.90",
        finalAmount: "48.90",
      },
    )
  })

  it("duplicate request reuses the pending row, then initiate still submits that row", async () => {
    const existingRow = makeRow("deduped-withdrawal-001")
    ;(
      BridgeAccountsRepo.findPendingWithdrawalWithoutTransfer as jest.Mock
    ).mockResolvedValue(existingRow)
    ;(BridgeAccountsRepo.updateWithdrawalFeeEstimates as jest.Mock).mockResolvedValue(
      existingRow,
    )
    ;(BridgeAccountsRepo.findWithdrawalById as jest.Mock).mockResolvedValue(existingRow)
    ;(BridgeAccountsRepo.updateWithdrawalTransferId as jest.Mock).mockResolvedValue({
      ...existingRow,
      bridgeTransferId: TRANSFER_ID,
      status: "submitted" as const,
      bridgeDeveloperFee: "1.00",
      bridgeExchangeFee: "0.10",
      subtotalAmount: "48.90",
      finalAmount: "48.90",
    })

    const first = await BridgeService.requestWithdrawal(
      ACCOUNT_ID,
      AMOUNT,
      EXTERNAL_ACCOUNT_ID,
    )
    const second = await BridgeService.requestWithdrawal(
      ACCOUNT_ID,
      AMOUNT,
      EXTERNAL_ACCOUNT_ID,
    )

    expect(BridgeAccountsRepo.createWithdrawal).not.toHaveBeenCalled()
    const firstPending = expectSuccess(first)
    const secondPending = expectSuccess(second)
    expect(firstPending).toMatchObject({ id: "deduped-withdrawal-001" })
    expect(secondPending).toMatchObject({ id: "deduped-withdrawal-001" })

    const initiated = expectSuccess(
      await BridgeService.initiateWithdrawal(ACCOUNT_ID, firstPending.id),
    )
    expect(initiated.bridgeTransferId).toBe(TRANSFER_ID)
    expect(BridgeAccountsRepo.updateWithdrawalTransferId).toHaveBeenCalledWith(
      "deduped-withdrawal-001",
      TRANSFER_ID,
      AMOUNT,
      "usd",
      BRIDGE_DEPOSIT_ADDRESS,
      {
        bridgeDeveloperFee: "1.00",
        bridgeExchangeFee: "0.10",
        subtotalAmount: "48.90",
        finalAmount: "48.90",
      },
    )
  })

  it("request then cancel marks the row cancelled and sends the cancelled notification", async () => {
    const requested = await BridgeService.requestWithdrawal(
      ACCOUNT_ID,
      AMOUNT,
      EXTERNAL_ACCOUNT_ID,
    )
    const pending = expectSuccess(requested)
    const cancelled = expectSuccess(
      await BridgeService.cancelWithdrawalRequest(ACCOUNT_ID, pending.id),
    )

    expect(cancelled.status).toBe("cancelled")
    expect(BridgeAccountsRepo.cancelWithdrawal).toHaveBeenCalledWith(
      ACCOUNT_ID as string,
      WITHDRAWAL_ID,
    )
    expect(sendBridgeWithdrawalNotificationBestEffort).toHaveBeenCalledWith({
      accountId: ACCOUNT_ID as string,
      amount: AMOUNT,
      currency: "usdt",
      outcome: "cancelled",
    })
    expect(BridgeClient.createTransfer).not.toHaveBeenCalled()
  })

  it("initiate returns BridgeWithdrawalNotFoundError for missing or wrong-owner withdrawalId", async () => {
    const { BridgeWithdrawalNotFoundError } = jest.requireActual(
      "@services/bridge/errors",
    )

    ;(BridgeAccountsRepo.findWithdrawalById as jest.Mock).mockResolvedValue(
      new RepositoryError("Withdrawal not found"),
    )
    expect(
      await BridgeService.initiateWithdrawal(ACCOUNT_ID, "missing-withdrawal"),
    ).toBeInstanceOf(BridgeWithdrawalNotFoundError)
    ;(BridgeAccountsRepo.findWithdrawalById as jest.Mock).mockResolvedValue(
      makeRow(WITHDRAWAL_ID, { accountId: "other-account" }),
    )
    expect(
      await BridgeService.initiateWithdrawal(ACCOUNT_ID, WITHDRAWAL_ID),
    ).toBeInstanceOf(BridgeWithdrawalNotFoundError)
    expect(BridgeClient.createTransfer).not.toHaveBeenCalled()
  })

  it("initiate returns BridgeWithdrawalAlreadyInitiatedError when the row was already submitted", async () => {
    const { BridgeWithdrawalAlreadyInitiatedError } = jest.requireActual(
      "@services/bridge/errors",
    )

    ;(BridgeAccountsRepo.findWithdrawalById as jest.Mock).mockResolvedValue(
      makeRow(WITHDRAWAL_ID, { bridgeTransferId: TRANSFER_ID, status: "submitted" }),
    )

    const result = await BridgeService.initiateWithdrawal(ACCOUNT_ID, WITHDRAWAL_ID)
    expect(result).toBeInstanceOf(BridgeWithdrawalAlreadyInitiatedError)
    expect(BridgeClient.createTransfer).not.toHaveBeenCalled()
  })

  it("cancel returns BridgeWithdrawalNotFoundError for missing or wrong-owner withdrawalId", async () => {
    const { BridgeWithdrawalNotFoundError } = jest.requireActual(
      "@services/bridge/errors",
    )

    ;(BridgeAccountsRepo.findWithdrawalById as jest.Mock).mockResolvedValue(
      new RepositoryError("Withdrawal not found"),
    )
    expect(
      await BridgeService.cancelWithdrawalRequest(ACCOUNT_ID, "missing-withdrawal"),
    ).toBeInstanceOf(BridgeWithdrawalNotFoundError)
    expect(sendBridgeWithdrawalNotificationBestEffort).not.toHaveBeenCalled()
    ;(BridgeAccountsRepo.findWithdrawalById as jest.Mock).mockResolvedValue(
      makeRow(WITHDRAWAL_ID, { accountId: "other-account" }),
    )
    expect(
      await BridgeService.cancelWithdrawalRequest(ACCOUNT_ID, WITHDRAWAL_ID),
    ).toBeInstanceOf(BridgeWithdrawalNotFoundError)
    expect(sendBridgeWithdrawalNotificationBestEffort).not.toHaveBeenCalled()
  })

  it("cancel returns BridgeWithdrawalAlreadyInitiatedError when bridgeTransferId is already set", async () => {
    const { BridgeWithdrawalAlreadyInitiatedError } = jest.requireActual(
      "@services/bridge/errors",
    )

    ;(BridgeAccountsRepo.findWithdrawalById as jest.Mock).mockResolvedValue(
      makeRow(WITHDRAWAL_ID, { bridgeTransferId: TRANSFER_ID, status: "submitted" }),
    )

    const result = await BridgeService.cancelWithdrawalRequest(ACCOUNT_ID, WITHDRAWAL_ID)
    expect(result).toBeInstanceOf(BridgeWithdrawalAlreadyInitiatedError)
    expect(BridgeAccountsRepo.cancelWithdrawal).not.toHaveBeenCalled()
    expect(sendBridgeWithdrawalNotificationBestEffort).not.toHaveBeenCalled()
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// getWithdrawals
// Returns the account's withdrawal history mapped to the GQL-facing shape
// (id/status/bridgeTransferId — NOT the old transferId/state fields).
// ─────────────────────────────────────────────────────────────────────────────

describe("getWithdrawals", () => {
  beforeEach(() => {
    jest.clearAllMocks()
    ;(AccountsRepository as jest.Mock).mockReturnValue({
      findById: jest.fn().mockResolvedValue(mockAccount),
    })
  })

  it("maps submitted rows to id/status — not transferId or state", async () => {
    ;(BridgeAccountsRepo.findWithdrawalsByAccountId as jest.Mock).mockResolvedValue([
      makeRow(WITHDRAWAL_ID, { bridgeTransferId: TRANSFER_ID, status: "submitted" }),
    ])

    const result = expectSuccess(await BridgeService.getWithdrawals(ACCOUNT_ID))

    expect(result).toHaveLength(1)
    expect(result[0]).toMatchObject({ id: WITHDRAWAL_ID, status: "submitted" })
    expect((result[0] as Record<string, unknown>).transferId).toBeUndefined()
    expect((result[0] as Record<string, unknown>).state).toBeUndefined()
  })

  it("includes bridgeTransferId for submitted/completed rows", async () => {
    ;(BridgeAccountsRepo.findWithdrawalsByAccountId as jest.Mock).mockResolvedValue([
      makeRow(WITHDRAWAL_ID, { bridgeTransferId: TRANSFER_ID, status: "completed" }),
    ])

    const result = expectSuccess(await BridgeService.getWithdrawals(ACCOUNT_ID))

    expect(result[0]).toMatchObject({
      bridgeTransferId: TRANSFER_ID,
      status: "completed",
    })
  })

  it("excludes pending rows that have no bridgeTransferId (pre-initiation)", async () => {
    ;(BridgeAccountsRepo.findWithdrawalsByAccountId as jest.Mock).mockResolvedValue([
      makeRow(WITHDRAWAL_ID), // bridgeTransferId: undefined — pre-approval
    ])

    const result = expectSuccess(await BridgeService.getWithdrawals(ACCOUNT_ID))

    expect(result).toHaveLength(0)
  })

  it("excludes cancelled rows without a bridgeTransferId, includes submitted/completed/failed", async () => {
    ;(BridgeAccountsRepo.findWithdrawalsByAccountId as jest.Mock).mockResolvedValue([
      makeRow("w-1", { status: "pending" }), // excluded
      makeRow("w-2", { status: "cancelled" }), // excluded (no transferId)
      makeRow("w-3", { status: "submitted", bridgeTransferId: TRANSFER_ID }),
      makeRow("w-4", { status: "completed", bridgeTransferId: "t-completed" }),
      makeRow("w-5", { status: "failed", bridgeTransferId: "t-failed" }),
    ])

    const result = expectSuccess(await BridgeService.getWithdrawals(ACCOUNT_ID))

    expect(result).toHaveLength(3)
    expect(result.map((r) => r.status)).toEqual(["submitted", "completed", "failed"])
  })

  it("formats createdAt as an ISO string", async () => {
    ;(BridgeAccountsRepo.findWithdrawalsByAccountId as jest.Mock).mockResolvedValue([
      makeRow(WITHDRAWAL_ID, { bridgeTransferId: TRANSFER_ID, status: "submitted" }),
    ])

    const result = expectSuccess(await BridgeService.getWithdrawals(ACCOUNT_ID))

    expect(result[0].createdAt).toBe(CREATED_AT.toISOString())
  })
})
