jest.mock("@services/tracing", () => ({
  addAttributesToCurrentSpan: jest.fn(),
}))
jest.mock("@services/logger", () => {
  const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() }
  return { baseLogger: logger }
})

const mockGetTransactionDetails = jest.fn()
jest.mock("@services/ibex/client", () => ({
  __esModule: true,
  default: { getTransactionDetails: (id: string) => mockGetTransactionDetails(id) },
}))

const mockFindLnSend = jest.fn()
const mockRecordLnSendTransaction = jest.fn()
const mockStoreLnSendFinalStatus = jest.fn()
jest.mock("@services/mongoose/internal-transfer-invoices", () => ({
  findLnSend: (args: unknown) => mockFindLnSend(args),
  recordLnSendTransaction: (args: unknown) => mockRecordLnSendTransaction(args),
  storeLnSendFinalStatus: (args: unknown) => mockStoreLnSendFinalStatus(args),
}))

const mockPaymentHashFromBolt11 = jest.fn()
jest.mock("@domain/bitcoin/lightning", () => ({
  ...jest.requireActual("@domain/bitcoin/lightning"),
  paymentHashFromBolt11: (bolt11: string) => mockPaymentHashFromBolt11(bolt11),
}))

import { getLnSendStatus, recordLnSendAttempt } from "@app/payments/ln-send-status"
import { PaymentSendStatus } from "@domain/bitcoin/lightning"
import { IbexError } from "@services/ibex/errors"
import { baseLogger } from "@services/logger"

import { capturedSettledLightningSend } from "test/flash/mocks/ibex/transaction-details-captured"

const HASH = "ab".repeat(32)
const walletId = "wallet-1" as WalletId
const paymentRequest = "lnbc1fakerequest"
const TX = "tx-1"

const transaction = (payment: Record<string, unknown>, accountId: string = walletId) => ({
  id: TX,
  accountId,
  payment: { hash: HASH, ...payment },
})

beforeEach(() => {
  jest.clearAllMocks()
  mockPaymentHashFromBolt11.mockReturnValue(HASH)
  mockFindLnSend.mockResolvedValue({ ibexTransactionId: TX })
  mockRecordLnSendTransaction.mockResolvedValue(true)
  mockStoreLnSendFinalStatus.mockResolvedValue(true)
})

describe("recordLnSendAttempt", () => {
  const attempt = { paymentRequest, senderWalletId: walletId, ibexTransactionId: TX }

  it("notes the transaction on the sender's marker", async () => {
    await recordLnSendAttempt(attempt)
    expect(mockRecordLnSendTransaction).toHaveBeenCalledWith({
      paymentHash: HASH,
      senderWalletId: walletId,
      ibexTransactionId: TX,
    })
  })

  it.each([[undefined], [null], [""], [42]])(
    "writes nothing when IBEX named no transaction (%p)",
    async (ibexTransactionId) => {
      await recordLnSendAttempt({ ...attempt, ibexTransactionId })
      expect(mockRecordLnSendTransaction).not.toHaveBeenCalled()
    },
  )

  it("writes nothing for an invoice it cannot read a hash from", async () => {
    mockPaymentHashFromBolt11.mockReturnValue(undefined)
    await recordLnSendAttempt(attempt)
    expect(mockRecordLnSendTransaction).not.toHaveBeenCalled()
  })

  it("never throws: a failed or throwing write is only logged", async () => {
    mockRecordLnSendTransaction.mockResolvedValue(new Error("mongo down"))
    await expect(recordLnSendAttempt(attempt)).resolves.toBeUndefined()
    mockRecordLnSendTransaction.mockRejectedValue(new Error("boom"))
    await expect(recordLnSendAttempt(attempt)).resolves.toBeUndefined()
    expect(baseLogger.warn).toHaveBeenCalledTimes(2)
  })
})

describe("getLnSendStatus", () => {
  const read = () => getLnSendStatus({ walletId, paymentRequest })

  it("returns null for an invoice it cannot read a hash from, without any read", async () => {
    mockPaymentHashFromBolt11.mockReturnValue(undefined)
    expect(await read()).toBeNull()
    expect(mockFindLnSend).not.toHaveBeenCalled()
    expect(mockGetTransactionDetails).not.toHaveBeenCalled()
  })

  it("looks for the caller's own send", async () => {
    mockGetTransactionDetails.mockResolvedValue(transaction({ statusId: 1 }))
    await read()
    expect(mockFindLnSend).toHaveBeenCalledWith({
      paymentHash: HASH,
      senderWalletId: walletId,
    })
  })

  it.each([
    ["the wallet never sent the invoice", null],
    ["the send was never answered with a transaction", {}],
  ])("returns null when %s, without asking IBEX", async (_, send) => {
    mockFindLnSend.mockResolvedValue(send)
    expect(await read()).toBeNull()
    expect(mockGetTransactionDetails).not.toHaveBeenCalled()
  })

  it("returns the lookup's error, without asking IBEX", async () => {
    const error = new Error("mongo down")
    mockFindLnSend.mockResolvedValue(error)
    expect(await read()).toBe(error)
    expect(mockGetTransactionDetails).not.toHaveBeenCalled()
  })

  it.each([
    ["success", PaymentSendStatus.Success],
    ["failed", PaymentSendStatus.Failure],
  ])("answers a stored %s outcome without asking IBEX", async (sendStatus, expected) => {
    mockFindLnSend.mockResolvedValue({ ibexTransactionId: TX, sendStatus })
    expect(await read()).toBe(expected)
    expect(mockGetTransactionDetails).not.toHaveBeenCalled()
  })

  it("reads the transaction the send became", async () => {
    mockGetTransactionDetails.mockResolvedValue(transaction({ statusId: 1 }))
    expect(await read()).toBe(PaymentSendStatus.Pending)
    expect(mockGetTransactionDetails).toHaveBeenCalledWith(TX)
    expect(mockStoreLnSendFinalStatus).not.toHaveBeenCalled()
  })

  it.each([
    [{ statusId: 2, status: { id: 2 } }, PaymentSendStatus.Success, "success"],
    [
      { statusId: 3, status: { id: 3 }, failureId: 2 },
      PaymentSendStatus.Failure,
      "failed",
    ],
  ])("returns and stores a final outcome %j", async (payment, expected, stored) => {
    mockGetTransactionDetails.mockResolvedValue(transaction(payment))
    expect(await read()).toBe(expected)
    expect(mockStoreLnSendFinalStatus).toHaveBeenCalledWith({
      paymentHash: HASH,
      senderWalletId: walletId,
      ibexTransactionId: TX,
      sendStatus: stored,
    })
  })

  it("still answers when the outcome cannot be stored", async () => {
    mockGetTransactionDetails.mockResolvedValue(transaction({ statusId: 3 }))
    mockStoreLnSendFinalStatus.mockResolvedValue(new Error("mongo down"))
    expect(await read()).toBe(PaymentSendStatus.Failure)
  })

  it("reads a real captured settled send as success", async () => {
    const { accountId, payment } = capturedSettledLightningSend
    mockPaymentHashFromBolt11.mockReturnValue(payment.hash)
    mockGetTransactionDetails.mockResolvedValue(capturedSettledLightningSend)
    expect(
      await getLnSendStatus({ walletId: accountId as WalletId, paymentRequest }),
    ).toBe(PaymentSendStatus.Success)
  })

  it("matches the payment hash whatever its case", async () => {
    mockGetTransactionDetails.mockResolvedValue(
      transaction({ hash: HASH.toUpperCase(), statusId: 2 }),
    )
    expect(await read()).toBe(PaymentSendStatus.Success)
  })

  it.each([
    ["another account", transaction({ statusId: 2 }, "someone-else")],
    ["another payment hash", transaction({ hash: "cd".repeat(32), statusId: 2 })],
    ["no payment", { id: TX, accountId: walletId }],
  ])("returns null and stores nothing for a transaction of %s", async (_, tx) => {
    mockGetTransactionDetails.mockResolvedValue(tx)
    expect(await read()).toBeNull()
    expect(mockStoreLnSendFinalStatus).not.toHaveBeenCalled()
    expect(baseLogger.error).toHaveBeenCalledTimes(1)
  })

  it("returns an IBEX error instead of a status", async () => {
    const error = new IbexError(new Error("IBEX is down"))
    mockGetTransactionDetails.mockResolvedValue(error)
    expect(await read()).toBe(error)
  })
})
