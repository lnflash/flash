const mockFindOneAndUpdate = jest.fn()
const mockUpdateOne = jest.fn()

jest.mock("@services/mongoose/schema", () => ({
  IbexOnChainPendingReceive: {
    findOneAndUpdate: (...args: unknown[]) => mockFindOneAndUpdate(...args),
    updateOne: (...args: unknown[]) => mockUpdateOne(...args),
  },
}))

import {
  FINAL_RECEIVE_TTL_MS,
  IbexOnChainPendingReceivesRepository,
  OPEN_RECEIVE_TTL_MS,
} from "@services/mongoose/ibex-onchain-pending-receives"

const now = new Date("2026-12-10T12:00:00.000Z")

beforeEach(() => jest.clearAllMocks())

describe("IbexOnChainPendingReceivesRepository (ENG-925)", () => {
  it("upserts an open status keyed on the IBEX transactionId, never reopening a final record", async () => {
    mockFindOneAndUpdate.mockResolvedValue({ ibexTransactionId: "tx-1" })

    const result = await IbexOnChainPendingReceivesRepository().upsert({
      ibexTransactionId: "tx-1",
      walletId: "wallet-1",
      walletCurrency: "USDT",
      amount: 12.5,
      address: undefined,
      status: "MEMPOOL",
      final: false,
      now,
    })

    expect(result).toEqual({ record: { ibexTransactionId: "tx-1" } })
    const [filter, update, options] = mockFindOneAndUpdate.mock.calls[0]
    expect(filter).toEqual({ ibexTransactionId: "tx-1", final: { $ne: true } })
    expect(options).toEqual({ upsert: true, new: true, lean: true })
    // first-seen time is set once; an absent field is never $set (no wipe)
    expect(update.$setOnInsert).toEqual({ createdAt: now })
    expect(update.$set).toEqual({
      walletId: "wallet-1",
      walletCurrency: "USDT",
      amount: 12.5,
      status: "MEMPOOL",
      final: false,
      updatedAt: now,
      expireAt: new Date(now.getTime() + OPEN_RECEIVE_TTL_MS),
    })
  })

  it("reports a duplicate-key collision on an open status (final record or lost insert race) as not applied", async () => {
    mockFindOneAndUpdate.mockRejectedValue(
      Object.assign(new Error("dup"), { code: 11000 }),
    )
    const result = await IbexOnChainPendingReceivesRepository().upsert({
      ibexTransactionId: "tx-1",
      walletId: "wallet-1",
      walletCurrency: "USDT",
      status: "MEMPOOL",
      final: false,
      now,
    })
    expect(result).toEqual({ notApplied: true })
  })

  it("finalizes by IBEX transactionId with the short expiry", async () => {
    mockFindOneAndUpdate.mockResolvedValue({ ibexTransactionId: "tx-1", final: true })
    await IbexOnChainPendingReceivesRepository().upsert({
      ibexTransactionId: "tx-1",
      walletId: "wallet-1",
      walletCurrency: "USDT",
      status: "CONFIRMED",
      final: true,
      now,
    })
    const [filter, update] = mockFindOneAndUpdate.mock.calls[0]
    expect(filter).toEqual({ ibexTransactionId: "tx-1" })
    expect(update.$set.expireAt).toEqual(new Date(now.getTime() + FINAL_RECEIVE_TTL_MS))
  })

  it("claims each push kind at most once", async () => {
    mockUpdateOne
      .mockResolvedValueOnce({ modifiedCount: 1 })
      .mockResolvedValueOnce({ modifiedCount: 0 })
    const repo = IbexOnChainPendingReceivesRepository()

    expect(
      await repo.claimPush({ ibexTransactionId: "tx-1", kind: "pending", now }),
    ).toBe(true)
    expect(
      await repo.claimPush({ ibexTransactionId: "tx-1", kind: "pending", now }),
    ).toBe(false)
    expect(mockUpdateOne).toHaveBeenCalledWith(
      { ibexTransactionId: "tx-1", pendingPushSentAt: { $exists: false } },
      { $set: { pendingPushSentAt: now } },
    )
  })
})
