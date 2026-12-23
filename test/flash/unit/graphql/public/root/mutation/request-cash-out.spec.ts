// Abuse auto-lock: requestCashout strikes only the all-zero bank account id.
// ERPNext bank account names are not UUIDs, so any other unknown name may be a
// stale one the app still holds and is refused without a strike.

const mockCreateOffer = jest.fn()
jest.mock("@app/offers/CashoutManager", () => ({
  __esModule: true,
  default: {
    createOffer: (...args: unknown[]) => mockCreateOffer(...args),
  },
}))

jest.mock("@config", () => ({
  Cashout: { Enabled: true },
  // read at module load by @graphql/error
  getOnChainWalletConfig: () => ({ dustThreshold: 546 }),
}))

const mockRecordAbuseStrike = jest.fn()
jest.mock("@app/accounts/record-abuse-strike", () => ({
  AbuseStrikeReasons: { forgedId: "forged-id" },
  recordAbuseStrike: (args: unknown) => mockRecordAbuseStrike(args),
}))

jest.mock("@services/logger", () => ({
  baseLogger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}))

import { ValidationError } from "@domain/shared"
import RequestCashoutMutation from "@graphql/public/root/mutation/offers/request-cash-out"

const walletId = "11111111-1111-4111-8111-111111111111"
const accountId = "64df1a2b3c4d5e6f78901234" as AccountId
const context = { domainAccount: { id: accountId } }

type Resolvable = {
  resolve: (
    source: unknown,
    args: { input: Record<string, unknown> },
    context: unknown,
    info: never,
  ) => Promise<unknown>
}

const requestCashout = (bankAccountId: string) =>
  (RequestCashoutMutation as unknown as Resolvable).resolve(
    null,
    { input: { walletId, amount: 2500, bankAccountId } },
    context,
    {} as never,
  ) as Promise<{ errors: unknown[] }>

describe("requestCashout abuse strikes", () => {
  beforeEach(() => jest.clearAllMocks())

  it.each([
    "00000000-0000-0000-0000-000000000000",
    "00000000000000000000000000000000",
    "00000000-0000-4000-8000-000000000001",
    "11111111-1111-4111-8111-111111111111",
  ])("strikes the all-zero bank account id %p once", async (bankAccountId) => {
    mockCreateOffer.mockResolvedValue(
      new ValidationError(`Bank account not found: ${bankAccountId}`),
    )

    const result = await requestCashout(bankAccountId)

    expect(result.errors).toHaveLength(1)
    expect(mockRecordAbuseStrike).toHaveBeenCalledTimes(1)
    expect(mockRecordAbuseStrike).toHaveBeenCalledWith({
      accountId,
      reason: "forged-id",
    })
  })

  it.each(["ACC-BANK-2026-00001", "3f2b9c1e-8d4a-4b7e-9f10-2a6c5d8e7b41"])(
    "does not strike an unknown but well-formed bank account %p",
    async (bankAccountId) => {
      mockCreateOffer.mockResolvedValue(
        new ValidationError(`Bank account not found: ${bankAccountId}`),
      )

      const result = await requestCashout(bankAccountId)

      expect(result.errors).toHaveLength(1)
      expect(mockRecordAbuseStrike).not.toHaveBeenCalled()
    },
  )

  it("does not strike an offer that is created", async () => {
    mockCreateOffer.mockResolvedValue({ id: "offer" })

    await requestCashout("ACC-BANK-2026-00001")

    expect(mockRecordAbuseStrike).not.toHaveBeenCalled()
  })
})
