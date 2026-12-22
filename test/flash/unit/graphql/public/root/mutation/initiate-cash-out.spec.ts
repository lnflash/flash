// ENG-695: initiateCashout answers a second execution of the same offer with a
// typed OFFER_ALREADY_EXECUTED error the client can branch on, not the generic
// server error, and keeps it out of the Critical exception stream.

const mockExecuteCashout = jest.fn()
const mockRecordException = jest.fn()

jest.mock("@app/offers/CashoutManager", () => ({
  __esModule: true,
  default: {
    executeCashout: (...args: unknown[]) => mockExecuteCashout(...args),
  },
}))

jest.mock("@config", () => ({
  Cashout: { Enabled: true },
  // read at module load by @graphql/error
  getOnChainWalletConfig: () => ({ dustThreshold: 546 }),
}))

jest.mock("@services/tracing", () => ({
  recordExceptionInCurrentSpan: (...args: unknown[]) => mockRecordException(...args),
}))

const mockRecordAbuseStrike = jest.fn()
jest.mock("@app/accounts/record-abuse-strike", () => ({
  AbuseStrikeReasons: { forgedId: "forged-id" },
  recordAbuseStrike: (args: unknown) => mockRecordAbuseStrike(args),
}))

jest.mock("@services/logger", () => ({
  baseLogger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}))

import { AccountCashoutHeldError } from "@domain/accounts"
import { OfferAlreadyExecuted, OfferNotFound } from "@domain/cache"
import { ErrorLevel } from "@domain/shared"
import { InternalServerError } from "@graphql/error"
import InitiateCashoutMutation from "@graphql/public/root/mutation/offers/initiate-cash-out"

const offerId = "aaaaaaaa-bbbb-4ccc-9ddd-eeeeeeeeeeee"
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

const initiateCashout = (input: { offerId: string } = { offerId }) =>
  (InitiateCashoutMutation as unknown as Resolvable).resolve(
    null,
    { input: { offerId: input.offerId, walletId } },
    context,
    {} as never,
  )

describe("initiateCashout resolver", () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it("returns the cashout id when the offer executes", async () => {
    mockExecuteCashout.mockResolvedValue({ cashoutId: "ACC-CSH-2026-00001" })

    const result = await initiateCashout()

    expect(mockExecuteCashout).toHaveBeenCalledWith(offerId, walletId, accountId)
    expect(result).toEqual({ errors: [], id: "ACC-CSH-2026-00001" })
    expect(mockRecordException).not.toHaveBeenCalled()
  })

  it("returns OFFER_ALREADY_EXECUTED and no id when the offer was already executed", async () => {
    mockExecuteCashout.mockResolvedValue(new OfferAlreadyExecuted())

    const result = await initiateCashout()

    expect(result).toEqual({
      errors: [
        expect.objectContaining({
          code: "OFFER_ALREADY_EXECUTED",
          message:
            "This cashout offer was already submitted and can't be reused. Check your transactions before starting a new cashout.",
        }),
      ],
      id: null,
    })
    expect(mockRecordException).not.toHaveBeenCalled()
  })

  // ENG-889: a cash-out hold reaches the user as a plain refusal that does not
  // say why, not as a server error.
  it("returns CASHOUT_UNAVAILABLE and no id when cash-outs are held", async () => {
    mockExecuteCashout.mockResolvedValue(new AccountCashoutHeldError())

    const result = await initiateCashout()

    expect(result).toEqual({
      errors: [
        expect.objectContaining({
          code: "CASHOUT_UNAVAILABLE",
          message: "Cash out is unavailable for this account. Please contact support.",
        }),
      ],
      id: null,
    })
    expect(mockRecordException).not.toHaveBeenCalled()
  })

  // Pins the unchanged catch-all for every other failure. Turning those into
  // typed { errors, id } payloads is a separate follow-up, not ENG-695.
  it("keeps every other failure on the generic server-error path", async () => {
    const notFound = new OfferNotFound()
    mockExecuteCashout.mockResolvedValue(notFound)

    const result = await initiateCashout()

    expect(result).toBeInstanceOf(InternalServerError)
    expect(mockRecordException).toHaveBeenCalledWith(
      expect.objectContaining({ error: notFound, level: ErrorLevel.Critical }),
    )
  })

  describe("abuse strikes", () => {
    it.each([
      ["the all-zero UUID", "00000000-0000-0000-0000-000000000000"],
      ["a non-UUID", "offer-1"],
      ["an injection attempt", "*"],
    ])("strikes %s as offerId", async (_label, forged) => {
      mockExecuteCashout.mockResolvedValue(new OfferNotFound())

      const result = await initiateCashout({ offerId: forged })

      expect(result).toBeInstanceOf(InternalServerError)
      expect(mockRecordAbuseStrike).toHaveBeenCalledTimes(1)
      expect(mockRecordAbuseStrike).toHaveBeenCalledWith({
        accountId,
        reason: "forged-id",
      })
    })

    it("does not strike a well-formed offer that expired or was never issued", async () => {
      mockExecuteCashout.mockResolvedValue(new OfferNotFound())

      await initiateCashout()

      expect(mockRecordAbuseStrike).not.toHaveBeenCalled()
    })

    it("does not strike an offer that was already executed", async () => {
      mockExecuteCashout.mockResolvedValue(new OfferAlreadyExecuted())

      await initiateCashout()

      expect(mockRecordAbuseStrike).not.toHaveBeenCalled()
    })

    it("does not strike a successful cash-out", async () => {
      mockExecuteCashout.mockResolvedValue({ cashoutId: "ACC-CSH-2026-00001" })

      await initiateCashout()

      expect(mockRecordAbuseStrike).not.toHaveBeenCalled()
    })
  })
})
