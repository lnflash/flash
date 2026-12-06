// A signed type-10 (crypto send) delivery reaches the USDT Send live TEST
// pilot only in USDT_SEND_MODE=test-pilot. It is stored before the answer
// (503 when storing fails, so IBEX redelivers) and read back only after it.

const mockRecordSignal = jest.fn()
const mockRecordHub = jest.fn()
const mockReconcileHub = jest.fn()
const mockPilot = jest.fn()

jest.mock("@services/ibex/webhook-server/middleware", () => ({
  validateIbexHubIp: jest.fn((_req, _res, next) => next()),
  verifyIbexHubSignature: jest.fn((_req, _res, next) => next()),
}))
jest.mock("@app/bridge/match-ibex-deposits", () => ({
  IBEX_CRYPTO_RECEIVE_TYPE_ID: 9,
  recordIbexCreditSignal: (...args: unknown[]) => mockRecordSignal(...args),
}))
jest.mock("@services/usdt-send", () => ({
  usdtSendHubService: () => mockPilot(),
}))
jest.mock("@services/logger", () => ({
  baseLogger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}))

import { hubTransactionsHandler } from "@services/ibex/webhook-server/routes/hub-transactions"

const response = () => {
  const order: string[] = []
  const res = {
    order,
    status: jest.fn((code: number) => {
      order.push(`status ${code}`)
      return res
    }),
    json: jest.fn(() => res),
  }
  return res
}
const request = (body: unknown) => ({
  body,
  header: (name: string) => (name === "webhook-id" ? "msg_1" : undefined),
})
const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve))
}
const send = {
  event: "Transactions",
  transaction: { id: "cs-1", transactionTypeId: 10, status: "completed" },
  sendInfo: { id: "si-1" },
}
const call = async (body: unknown) => {
  const res = response()
  await hubTransactionsHandler(request(body) as never, res as never)
  await flush()
  return res
}

const saved = process.env.USDT_SEND_MODE
afterEach(() => {
  if (saved === undefined) delete process.env.USDT_SEND_MODE
  else process.env.USDT_SEND_MODE = saved
})
beforeEach(() => {
  jest.clearAllMocks()
  mockRecordHub.mockResolvedValue("recorded")
  mockReconcileHub.mockResolvedValue("reconciled")
  mockPilot.mockReturnValue({
    recordHubSignal: mockRecordHub,
    reconcileHubSignal: mockReconcileHub,
  })
})

describe("IBEX Hub crypto send → USDT Send live TEST pilot", () => {
  it("acknowledges an unconfigured TEST delivery after checking for a recovery service", async () => {
    delete process.env.USDT_SEND_MODE
    mockPilot.mockReturnValueOnce(null)
    const res = await call(send)
    expect(res.order).toEqual(["status 200"])
    expect(mockPilot).toHaveBeenCalled()
    expect(mockRecordSignal).not.toHaveBeenCalled()
  })

  it("stores the delivery before answering, then reconciles by read-back", async () => {
    process.env.USDT_SEND_MODE = "test-pilot"
    const res = await call(send)
    expect(res.order).toEqual(["status 200"])
    const input = {
      kind: "signal",
      transactionId: "cs-1",
      sendInfoId: "si-1",
      // Recipient facts the signed body names travel with the trigger.
      facts: { sendInfoId: "si-1" },
      webhookId: "msg_1",
    }
    expect(mockRecordHub).toHaveBeenCalledWith(input)
    expect(mockReconcileHub).toHaveBeenCalledWith(input, { recorded: true })
    expect(mockRecordHub.mock.invocationCallOrder[0]).toBeLessThan(
      res.status.mock.invocationCallOrder[0],
    )
    expect(mockReconcileHub.mock.invocationCallOrder[0]).toBeGreaterThan(
      res.status.mock.invocationCallOrder[0],
    )
    expect(mockRecordSignal).not.toHaveBeenCalled()
  })

  it("asks IBEX to redeliver when storing fails, and reconciles nothing", async () => {
    process.env.USDT_SEND_MODE = "test-pilot"
    mockRecordHub.mockRejectedValueOnce(new Error("mongo down"))
    const res = await call(send)
    expect(res.order).toEqual(["status 503"])
    expect(mockReconcileHub).not.toHaveBeenCalled()
  })

  it("answers 200 without storing a malformed or unconfigured delivery", async () => {
    process.env.USDT_SEND_MODE = "test-pilot"
    const conflicting = {
      ...send,
      transaction: { ...send.transaction, sendInfo: { id: "si-2" } },
    }
    expect((await call(conflicting)).order).toEqual(["status 200"])
    expect(mockRecordHub).not.toHaveBeenCalled()
    mockPilot.mockReturnValueOnce(null)
    expect((await call(send)).order).toEqual(["status 200"])
    expect(mockRecordHub).not.toHaveBeenCalled()
  })
})

describe("IBEX Hub crypto send → production USDT Send", () => {
  it("takes the same signed path: stored before the answer, reconciled after", async () => {
    process.env.USDT_SEND_MODE = "production"
    const res = await call(send)
    expect(res.order).toEqual(["status 200"])
    expect(mockRecordHub).toHaveBeenCalledTimes(1)
    expect(mockReconcileHub).toHaveBeenCalledTimes(1)
    expect(mockRecordSignal).not.toHaveBeenCalled()
  })

  it("asks IBEX to redeliver when storing fails", async () => {
    process.env.USDT_SEND_MODE = "production"
    mockRecordHub.mockRejectedValueOnce(new Error("mongo down"))
    expect((await call(send)).order).toEqual(["status 503"])
    expect(mockReconcileHub).not.toHaveBeenCalled()
  })

  it("leaves the crypto receive (type 9) path exactly as before", async () => {
    process.env.USDT_SEND_MODE = "production"
    mockRecordSignal.mockResolvedValueOnce("recorded")
    const receive = {
      event: "Transactions",
      transaction: { id: "rx-1", transactionTypeId: 9, status: "completed" },
    }
    const res = await call(receive)
    expect(res.order).toEqual(["status 200"])
    expect(mockRecordSignal).toHaveBeenCalledWith({
      ibexTransactionId: "rx-1",
      webhookId: "msg_1",
    })
    expect(mockPilot).not.toHaveBeenCalled()
    expect(mockRecordHub).not.toHaveBeenCalled()
  })
})
