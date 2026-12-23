const mockAddInvoiceForSelfForUsdWallet = jest.fn()
const mockRecordAbuseStrike = jest.fn()

jest.mock("@app/index", () => ({
  Wallets: {
    addInvoiceForSelfForUsdWallet: (...args: unknown[]) =>
      mockAddInvoiceForSelfForUsdWallet(...args),
  },
}))

jest.mock("@app/cash-wallet-cutover", () => ({
  resolveCashWalletMutationWalletIdForAccount: jest.fn(
    async ({ walletId }: { walletId: WalletId }) => walletId,
  ),
}))

jest.mock("@app/accounts/record-abuse-strike", () => ({
  AbuseStrikeReasons: { invalidInvoiceAmount: "invalid-invoice-amount" },
  recordAbuseStrike: (...args: unknown[]) => mockRecordAbuseStrike(...args),
}))

import { InvoiceCreateRateLimiterExceededError } from "@domain/rate-limit/errors"
import { InvalidUsdPaymentAmountError } from "@domain/shared"
import LnUsdInvoiceCreateMutation from "@graphql/public/root/mutation/ln-usd-invoice-create"

const create = (amount: number, sessionId = "kratos-session") =>
  LnUsdInvoiceCreateMutation.resolve?.(
    null,
    { input: { walletId: "11111111-1111-4111-8111-111111111111", amount } },
    {
      domainAccount: { id: "account-id" },
      sessionId,
    } as unknown as GraphQLPublicContextAuth,
    {} as never,
  )

describe("lnUsdInvoiceCreate counts a negative amount towards the abuse auto-lock", () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockAddInvoiceForSelfForUsdWallet.mockResolvedValue({ paymentRequest: "lnbc1" })
  })

  it("strikes once and returns the refusal", async () => {
    mockAddInvoiceForSelfForUsdWallet.mockResolvedValue(
      new InvalidUsdPaymentAmountError(),
    )

    const result = (await create(-100)) as { errors: unknown[]; invoice?: unknown }

    expect(mockRecordAbuseStrike).toHaveBeenCalledTimes(1)
    expect(mockRecordAbuseStrike).toHaveBeenCalledWith({
      accountId: "account-id",
      reason: "invalid-invoice-amount",
      maxMode: undefined,
    })
    expect(result.errors).toHaveLength(1)
    expect(result.invoice).toBeUndefined()
  })

  it("only reports, never locks, an API key's request", async () => {
    mockAddInvoiceForSelfForUsdWallet.mockResolvedValue(
      new InvalidUsdPaymentAmountError(),
    )

    await create(-100, "apikey:key-id")

    expect(mockRecordAbuseStrike).toHaveBeenCalledWith(
      expect.objectContaining({ maxMode: "log-only" }),
    )
  })

  it("does not strike a request the rate limit refused", async () => {
    mockAddInvoiceForSelfForUsdWallet.mockResolvedValue(
      new InvoiceCreateRateLimiterExceededError(),
    )

    await create(-100)

    expect(mockRecordAbuseStrike).not.toHaveBeenCalled()
  })

  it.each([0, 0.5, 100])("does not strike %s", async (amount) => {
    await create(amount)

    expect(mockRecordAbuseStrike).not.toHaveBeenCalled()
    expect(mockAddInvoiceForSelfForUsdWallet).toHaveBeenCalled()
  })
})
