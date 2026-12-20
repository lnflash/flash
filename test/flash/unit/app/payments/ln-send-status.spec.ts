jest.mock("@services/tracing", () => ({
  addAttributesToCurrentSpan: jest.fn(),
  recordExceptionInCurrentSpan: jest.fn(),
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
const mockOpen = jest.fn()
const mockClose = jest.fn()
const mockMarkSettled = jest.fn()
const mockNoteRead = jest.fn()
const mockMarkAnsweredPending = jest.fn()
jest.mock("@services/mongoose/internal-transfer-invoices", () => ({
  findLnSend: (args: unknown) => mockFindLnSend(args),
  openLnSendAttempt: (args: unknown) => mockOpen(args),
  closeLnSendAttempt: (args: unknown) => mockClose(args),
  markLnSendSettled: (args: unknown) => mockMarkSettled(args),
  noteLnSendRead: (args: unknown) => mockNoteRead(args),
  markLnSendAnsweredPending: (args: unknown, opts: unknown) =>
    mockMarkAnsweredPending(args, opts),
}))

const mockPaymentHashFromBolt11 = jest.fn()
jest.mock("@domain/bitcoin/lightning", () => ({
  ...jest.requireActual("@domain/bitcoin/lightning"),
  paymentHashFromBolt11: (bolt11: string) => mockPaymentHashFromBolt11(bolt11),
}))

import {
  LN_SEND_READ_REUSE_MS,
  MAX_READABLE_ATTEMPTS,
  getLnSendStatus,
  trackLnSend,
} from "@app/payments/ln-send-status"
import { PaymentSendStatus } from "@domain/bitcoin/lightning"
import { IbexError } from "@services/ibex/errors"
import { baseLogger } from "@services/logger"

import { capturedSettledLightningSend } from "test/flash/mocks/ibex/transaction-details-captured"

const HASH = "ab".repeat(32)
const walletId = "wallet-1" as WalletId
const paymentRequest = "lnbc1fakerequest"
const key = { paymentHash: HASH, senderWalletId: walletId }
const now = new Date("2026-12-19T20:00:00Z")

const ibexErrorWithCode = (httpCode: number) =>
  Object.assign(new IbexError(new Error(`IBEX answered ${httpCode}`)), { httpCode })

const record = (over: Record<string, unknown> = {}) => ({
  ibexTransactionIds: ["tx-1"],
  openAttempts: 0,
  settled: false,
  lastRead: undefined,
  ...over,
})

const transaction = (payment: Record<string, unknown>, accountId: string = walletId) => ({
  accountId,
  payment: { hash: HASH, ...payment },
})
const FAILED = transaction({ statusId: 3, status: { id: 3 }, failureId: 2 })
const IN_FLIGHT = transaction({ statusId: 1, status: { id: 1 } })
const SETTLED = transaction({ statusId: 2, status: { id: 2 } })

beforeEach(() => {
  jest.clearAllMocks()
  mockPaymentHashFromBolt11.mockReturnValue(HASH)
  mockFindLnSend.mockResolvedValue(record())
  for (const write of [
    mockOpen,
    mockClose,
    mockMarkSettled,
    mockNoteRead,
    mockMarkAnsweredPending,
  ]) {
    write.mockResolvedValue(true)
  }
})

describe("trackLnSend", () => {
  const track = (response: unknown) => {
    const pay = jest.fn().mockResolvedValue(response)
    return {
      pay,
      result: trackLnSend({ paymentRequest, senderWalletId: walletId, pay }),
    }
  }

  it("opens the attempt before paying and closes it with IBEX's transaction", async () => {
    const response = { transaction: { id: "tx-1" } }
    const order: string[] = []
    mockOpen.mockImplementation(async () => order.push("open"))
    const pay = jest.fn(async () => {
      order.push("pay")
      return response
    })

    await expect(
      trackLnSend({ paymentRequest, senderWalletId: walletId, pay }),
    ).resolves.toBe(response)

    expect(order).toEqual(["open", "pay"])
    expect(mockOpen).toHaveBeenCalledWith(key)
    expect(mockClose).toHaveBeenCalledWith({ ...key, ibexTransactionId: "tx-1" })
  })

  it.each([
    [{}],
    [{ transaction: null }],
    [{ transaction: { id: "" } }],
    [{ transaction: { id: 7 } }],
  ])("leaves the attempt open when IBEX names no transaction (%j)", async (response) => {
    await expect(track(response).result).resolves.toBe(response)
    expect(mockClose).not.toHaveBeenCalled()
  })

  it("closes the attempt, with no transaction, when IBEX refuses the payment outright", async () => {
    const refused = ibexErrorWithCode(400)
    await expect(track(refused).result).resolves.toBe(refused)
    expect(mockClose).toHaveBeenCalledWith(key)
  })

  it.each([[500], [502], [408], [undefined]])(
    "leaves the attempt open when IBEX's answer settles nothing (http %p)",
    async (httpCode) => {
      const unknown = ibexErrorWithCode(httpCode as number)
      await expect(track(unknown).result).resolves.toBe(unknown)
      expect(mockOpen).toHaveBeenCalledTimes(1)
      expect(mockClose).not.toHaveBeenCalled()
    },
  )

  it("pays untracked when the invoice has no readable hash", async () => {
    mockPaymentHashFromBolt11.mockReturnValue(undefined)
    const response = { transaction: { id: "tx-1" } }
    const { pay, result } = track(response)
    await expect(result).resolves.toBe(response)
    expect(pay).toHaveBeenCalledTimes(1)
    expect(mockOpen).not.toHaveBeenCalled()
    expect(mockClose).not.toHaveBeenCalled()
  })

  it("marks a send whose answer was pending for the outcome push", async () => {
    const response = { transaction: { id: "tx-1", payment: { statusId: 1 } } }
    await expect(track(response).result).resolves.toBe(response)
    expect(mockMarkAnsweredPending).toHaveBeenCalledWith(key, {
      at: expect.any(Date),
      checkAfter: expect.any(Date),
    })
    const [, { at, checkAfter }] = mockMarkAnsweredPending.mock.calls[0]
    expect(checkAfter.getTime() - at.getTime()).toBe(60_000)
  })

  it.each([[2], [3]])(
    "does not mark a send IBEX already settled or failed (status %p)",
    async (statusId) => {
      const response = {
        transaction: { id: "tx-1", payment: { statusId, status: { id: statusId } } },
      }
      await track(response).result
      expect(mockMarkAnsweredPending).not.toHaveBeenCalled()
    },
  )

  it("still pays, once, and returns IBEX's answer when every write fails or throws", async () => {
    mockOpen.mockRejectedValue(new Error("boom"))
    mockClose.mockResolvedValue(new Error("mongo down"))
    mockMarkAnsweredPending.mockResolvedValue(new Error("mongo down"))
    const response = { transaction: { id: "tx-1" } }
    const { pay, result } = track(response)
    await expect(result).resolves.toBe(response)
    expect(pay).toHaveBeenCalledTimes(1)
    expect(baseLogger.warn).toHaveBeenCalledTimes(3)
  })

  it("does not swallow a throwing pay", async () => {
    const pay = jest.fn().mockRejectedValue(new Error("pay threw"))
    await expect(
      trackLnSend({ paymentRequest, senderWalletId: walletId, pay }),
    ).rejects.toThrow("pay threw")
  })
})

describe("getLnSendStatus", () => {
  const read = () => getLnSendStatus({ walletId, paymentRequest, now })
  const ibexAnswers = (byId: Record<string, unknown>) =>
    mockGetTransactionDetails.mockImplementation(async (id: string) => byId[id])

  it("returns null for an invoice it cannot read a hash from, without any read", async () => {
    mockPaymentHashFromBolt11.mockReturnValue(undefined)
    expect(await read()).toBeNull()
    expect(mockFindLnSend).not.toHaveBeenCalled()
    expect(mockGetTransactionDetails).not.toHaveBeenCalled()
  })

  it("looks for the caller's own send", async () => {
    ibexAnswers({ "tx-1": IN_FLIGHT })
    await read()
    expect(mockFindLnSend).toHaveBeenCalledWith(key)
  })

  it.each([
    ["the wallet never sent the invoice", null],
    ["no attempt became a transaction", record({ ibexTransactionIds: [] })],
    [
      "no attempt became a transaction and one is open",
      record({ ibexTransactionIds: [], openAttempts: 1 }),
    ],
    [
      "there are more attempts than are read back",
      record({
        ibexTransactionIds: Array.from(
          { length: MAX_READABLE_ATTEMPTS + 1 },
          (_, i) => `tx-${i}`,
        ),
      }),
    ],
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

  it("answers a stored settlement without asking IBEX", async () => {
    mockFindLnSend.mockResolvedValue(record({ settled: true, openAttempts: 3 }))
    expect(await read()).toBe(PaymentSendStatus.Success)
    expect(mockGetTransactionDetails).not.toHaveBeenCalled()
  })

  describe("one attempt", () => {
    it("is pending while IBEX is routing, and the answer is noted", async () => {
      ibexAnswers({ "tx-1": IN_FLIGHT })
      expect(await read()).toBe(PaymentSendStatus.Pending)
      expect(mockGetTransactionDetails).toHaveBeenCalledWith("tx-1")
      expect(mockNoteRead).toHaveBeenCalledWith({
        ...key,
        status: "pending",
        at: now,
        readFrom: { ibexTransactionIds: ["tx-1"], openAttempts: 0 },
      })
      expect(mockMarkSettled).not.toHaveBeenCalled()
    })

    it("is failed when IBEX failed it", async () => {
      ibexAnswers({ "tx-1": FAILED })
      expect(await read()).toBe(PaymentSendStatus.Failure)
      expect(mockNoteRead).toHaveBeenCalledWith(
        expect.objectContaining({ status: "failed" }),
      )
    })

    it("is success when IBEX settled it, and that is stored", async () => {
      ibexAnswers({ "tx-1": SETTLED })
      expect(await read()).toBe(PaymentSendStatus.Success)
      expect(mockMarkSettled).toHaveBeenCalledWith(key)
      expect(mockNoteRead).not.toHaveBeenCalled()
    })

    it("is pending, never failed, when IBEX reports no recognisable status", async () => {
      ibexAnswers({ "tx-1": transaction({}) })
      expect(await read()).toBe(PaymentSendStatus.Pending)
    })

    it("reads a real captured settled send as success", async () => {
      const { accountId, payment } = capturedSettledLightningSend
      mockPaymentHashFromBolt11.mockReturnValue(payment.hash)
      ibexAnswers({ "tx-1": capturedSettledLightningSend })
      expect(
        await getLnSendStatus({ walletId: accountId as WalletId, paymentRequest, now }),
      ).toBe(PaymentSendStatus.Success)
    })

    it("matches the payment hash whatever its case", async () => {
      ibexAnswers({ "tx-1": transaction({ hash: HASH.toUpperCase(), statusId: 2 }) })
      expect(await read()).toBe(PaymentSendStatus.Success)
    })

    it("still answers when nothing can be written", async () => {
      mockNoteRead.mockResolvedValue(new Error("mongo down"))
      ibexAnswers({ "tx-1": FAILED })
      expect(await read()).toBe(PaymentSendStatus.Failure)
      mockMarkSettled.mockRejectedValue(new Error("boom"))
      ibexAnswers({ "tx-1": SETTLED })
      expect(await read()).toBe(PaymentSendStatus.Success)
    })
  })

  describe("a transaction that is not the caller's send", () => {
    it.each([
      ["another account", transaction({ statusId: 2 }, "someone-else")],
      ["another payment hash", transaction({ hash: "cd".repeat(32), statusId: 2 })],
      ["no payment", { accountId: walletId }],
    ])("returns null and stores nothing for %s", async (_, tx) => {
      ibexAnswers({ "tx-1": tx })
      expect(await read()).toBeNull()
      expect(mockMarkSettled).not.toHaveBeenCalled()
      expect(mockNoteRead).not.toHaveBeenCalled()
      expect(baseLogger.error).toHaveBeenCalledTimes(1)
    })
  })

  describe("retries of the same invoice", () => {
    const two = (over: Record<string, unknown> = {}) =>
      mockFindLnSend.mockResolvedValue(
        record({ ibexTransactionIds: ["tx-1", "tx-2"], ...over }),
      )

    it("is success when a later attempt settled after an earlier one failed", async () => {
      two()
      ibexAnswers({ "tx-1": FAILED, "tx-2": SETTLED })
      expect(await read()).toBe(PaymentSendStatus.Success)
    })

    it("is success when an earlier attempt settled and a duplicate send failed", async () => {
      two()
      ibexAnswers({ "tx-1": SETTLED, "tx-2": FAILED })
      expect(await read()).toBe(PaymentSendStatus.Success)
    })

    it("is pending while any attempt is still in flight", async () => {
      two()
      ibexAnswers({ "tx-1": FAILED, "tx-2": IN_FLIGHT })
      expect(await read()).toBe(PaymentSendStatus.Pending)
    })

    it("is failed only when every attempt failed", async () => {
      two()
      ibexAnswers({ "tx-1": FAILED, "tx-2": FAILED })
      expect(await read()).toBe(PaymentSendStatus.Failure)
    })

    it("is unknown, not failed, while an attempt IBEX never answered is open", async () => {
      mockFindLnSend.mockResolvedValue(record({ openAttempts: 1 }))
      ibexAnswers({ "tx-1": FAILED })
      expect(await read()).toBeNull()
      expect(mockNoteRead).not.toHaveBeenCalled()
    })

    it("is still success or pending with an open attempt", async () => {
      mockFindLnSend.mockResolvedValue(record({ openAttempts: 1 }))
      ibexAnswers({ "tx-1": IN_FLIGHT })
      expect(await read()).toBe(PaymentSendStatus.Pending)
      ibexAnswers({ "tx-1": SETTLED })
      expect(await read()).toBe(PaymentSendStatus.Success)
    })
  })

  describe("polling", () => {
    const lastRead = (status: string, ageMs: number) =>
      mockFindLnSend.mockResolvedValue(
        record({ lastRead: { status, at: new Date(now.getTime() - ageMs) } }),
      )

    it.each([
      ["pending", PaymentSendStatus.Pending],
      ["failed", PaymentSendStatus.Failure],
    ])("reuses a fresh %s answer without asking IBEX", async (status, expected) => {
      lastRead(status, LN_SEND_READ_REUSE_MS - 1)
      expect(await read()).toBe(expected)
      expect(mockGetTransactionDetails).not.toHaveBeenCalled()
    })

    it("asks IBEX again once the answer is old", async () => {
      lastRead("pending", LN_SEND_READ_REUSE_MS)
      ibexAnswers({ "tx-1": SETTLED })
      expect(await read()).toBe(PaymentSendStatus.Success)
    })

    it("ignores an answer dated in the future", async () => {
      lastRead("failed", -60_000)
      ibexAnswers({ "tx-1": IN_FLIGHT })
      expect(await read()).toBe(PaymentSendStatus.Pending)
    })
  })

  it("returns an IBEX error instead of a status", async () => {
    const error = new IbexError(new Error("IBEX is down"))
    mockGetTransactionDetails.mockResolvedValue(error)
    expect(await read()).toBe(error)
    expect(mockNoteRead).not.toHaveBeenCalled()
  })
})
