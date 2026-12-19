const mockGetLnSendStatus = jest.fn()
jest.mock("@app/payments/get-ln-send-status", () => ({
  getLnSendStatus: (args: unknown) => mockGetLnSendStatus(args),
}))

import { PaymentSendStatus } from "@domain/bitcoin/lightning"
import { queryFields } from "@graphql/public/queries"
import LnInvoicePaymentSendStatusQuery from "@graphql/public/root/query/ln-invoice-payment-send-status"
import { IbexError } from "@services/ibex/errors"

type Args = { input: { walletId: unknown; paymentRequest: unknown } }
const resolve = LnInvoicePaymentSendStatusQuery.resolve as (
  parent: unknown,
  args: Args,
  context: { domainAccount?: unknown },
) => Promise<{ errors: unknown[]; status: string | null }>

const input = { walletId: "wallet-1", paymentRequest: "lnbc1fakerequest" }
const context = { domainAccount: { id: "account-1" } }

beforeEach(() => jest.clearAllMocks())

describe("lnInvoicePaymentSendStatus query", () => {
  it("is a wallet-level field, so the wallet must belong to the caller", () => {
    expect(queryFields.authed.atWalletLevel.lnInvoicePaymentSendStatus).toBe(
      LnInvoicePaymentSendStatusQuery,
    )
  })

  it.each([
    [PaymentSendStatus.Success, "success"],
    [PaymentSendStatus.Failure, "failed"],
    [PaymentSendStatus.Pending, "pending"],
  ])("returns the status %j", async (status, expected) => {
    mockGetLnSendStatus.mockResolvedValue(status)
    expect(await resolve(undefined, { input }, context)).toEqual({
      errors: [],
      status: expected,
    })
    expect(mockGetLnSendStatus).toHaveBeenCalledWith(input)
  })

  it("returns a null status when the wallet has no record of the send", async () => {
    mockGetLnSendStatus.mockResolvedValue(null)
    expect(await resolve(undefined, { input }, context)).toEqual({
      errors: [],
      status: null,
    })
  })

  it("throws an IBEX error instead of reporting a status", async () => {
    mockGetLnSendStatus.mockResolvedValue(new IbexError(new Error("IBEX is down")))
    await expect(resolve(undefined, { input }, context)).rejects.toBeInstanceOf(Error)
  })

  it("throws on an invalid input without reading anything", async () => {
    const invalid = new Error("bad wallet id")
    await expect(
      resolve(undefined, { input: { ...input, walletId: invalid } }, context),
    ).rejects.toBe(invalid)
    expect(mockGetLnSendStatus).not.toHaveBeenCalled()
  })

  it("refuses a caller with no account", async () => {
    await expect(resolve(undefined, { input }, {})).rejects.toThrow(
      "Authentication required",
    )
    expect(mockGetLnSendStatus).not.toHaveBeenCalled()
  })
})
