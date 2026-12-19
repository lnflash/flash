jest.mock("@services/tracing", () => ({
  addAttributesToCurrentSpan: jest.fn(),
}))

const mockPaymentFromHash = jest.fn()
jest.mock("@services/ibex/client", () => ({
  __esModule: true,
  default: { paymentFromHash: (hash: string) => mockPaymentFromHash(hash) },
}))

const mockHasMarker = jest.fn()
jest.mock("@services/mongoose/internal-transfer-invoices", () => ({
  hasInternalTransferInvoice: (args: unknown) => mockHasMarker(args),
}))

const mockPaymentHashFromBolt11 = jest.fn()
jest.mock("@domain/bitcoin/lightning", () => ({
  ...jest.requireActual("@domain/bitcoin/lightning"),
  paymentHashFromBolt11: (bolt11: string) => mockPaymentHashFromBolt11(bolt11),
}))

import { getLnSendStatus } from "@app/payments/get-ln-send-status"
import { PaymentSendStatus } from "@domain/bitcoin/lightning"
import { IbexError } from "@services/ibex/errors"

const HASH = "ab".repeat(32)
const walletId = "wallet-1" as WalletId
const paymentRequest = "lnbc1fakerequest"

const ibexErrorWithCode = (httpCode: number) =>
  Object.assign(new IbexError(new Error(`IBEX answered ${httpCode}`)), { httpCode })

beforeEach(() => {
  jest.clearAllMocks()
  mockPaymentHashFromBolt11.mockReturnValue(HASH)
  mockHasMarker.mockResolvedValue(true)
})

describe("getLnSendStatus", () => {
  it("returns null for an invoice it cannot read a hash from, without asking IBEX", async () => {
    mockPaymentHashFromBolt11.mockReturnValue(undefined)
    expect(await getLnSendStatus({ walletId, paymentRequest })).toBeNull()
    expect(mockHasMarker).not.toHaveBeenCalled()
    expect(mockPaymentFromHash).not.toHaveBeenCalled()
  })

  it("returns null when this wallet never sent the invoice, without asking IBEX", async () => {
    mockHasMarker.mockResolvedValue(false)
    expect(await getLnSendStatus({ walletId, paymentRequest })).toBeNull()
    expect(mockPaymentFromHash).not.toHaveBeenCalled()
  })

  it("looks for the caller's own ln-send marker", async () => {
    mockPaymentFromHash.mockResolvedValue({ statusId: 1 })
    await getLnSendStatus({ walletId, paymentRequest })
    expect(mockHasMarker).toHaveBeenCalledWith({
      paymentHash: HASH,
      senderWalletId: walletId,
      origin: "ln-send",
    })
  })

  it("returns the marker lookup's error, without asking IBEX", async () => {
    const error = new Error("mongo down")
    mockHasMarker.mockResolvedValue(error)
    expect(await getLnSendStatus({ walletId, paymentRequest })).toBe(error)
    expect(mockPaymentFromHash).not.toHaveBeenCalled()
  })

  it.each([
    [{ statusId: 1, status: { id: 1 } }, PaymentSendStatus.Pending],
    [{ statusId: 2, status: { id: 2 } }, PaymentSendStatus.Success],
    [{ statusId: 3, status: { id: 3 }, failureId: 2 }, PaymentSendStatus.Failure],
    [{}, PaymentSendStatus.Pending],
  ])("maps IBEX's payment %j", async (payment, expected) => {
    mockPaymentFromHash.mockResolvedValue(payment)
    expect(await getLnSendStatus({ walletId, paymentRequest })).toBe(expected)
    expect(mockPaymentFromHash).toHaveBeenCalledWith(HASH)
  })

  it("reads a payment IBEX does not know yet as pending, never failed", async () => {
    mockPaymentFromHash.mockResolvedValue(ibexErrorWithCode(404))
    expect(await getLnSendStatus({ walletId, paymentRequest })).toBe(
      PaymentSendStatus.Pending,
    )
  })

  it("returns any other IBEX error", async () => {
    const error = ibexErrorWithCode(500)
    mockPaymentFromHash.mockResolvedValue(error)
    expect(await getLnSendStatus({ walletId, paymentRequest })).toBe(error)
  })
})
