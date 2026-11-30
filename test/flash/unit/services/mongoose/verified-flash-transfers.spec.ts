import { InternalTransferInvoice, VerifiedFlashTransfer } from "@services/mongoose/schema"
import {
  findVerifiedFlashTransfer,
  recordVerifiedFlashTransfer,
} from "@services/mongoose/verified-flash-transfers"

const HASH = "AB".repeat(32)

describe("VerifiedFlashTransfer model", () => {
  it("is unique per payment hash and, unlike the internal-transfer marker, never expires", () => {
    const indexes = VerifiedFlashTransfer.schema.indexes()

    expect(indexes).toEqual([
      [{ paymentHash: 1 }, expect.objectContaining({ unique: true })],
    ])
    expect(indexes.some(([, options]) => "expireAfterSeconds" in options)).toBe(false)
    // The marker it outlives does expire.
    expect(
      InternalTransferInvoice.schema
        .indexes()
        .some(([, options]) => typeof options.expireAfterSeconds === "number"),
    ).toBe(true)
  })

  it("rejects an unknown source", () => {
    const doc = new VerifiedFlashTransfer({
      paymentHash: HASH,
      senderWalletId: "a",
      recipientWalletId: "b",
      source: "memo",
    })
    expect(doc.validateSync()?.errors.source).toBeDefined()
  })
})

describe("recordVerifiedFlashTransfer", () => {
  afterEach(() => jest.restoreAllMocks())

  it("stores the lower-cased hash", async () => {
    const create = jest
      .spyOn(VerifiedFlashTransfer, "create")
      .mockResolvedValue([] as never)

    await expect(
      recordVerifiedFlashTransfer({
        paymentHash: HASH,
        senderWalletId: "sender",
        recipientWalletId: "recipient",
        source: "send",
      }),
    ).resolves.toBe(true)
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ paymentHash: HASH.toLowerCase(), source: "send" }),
    )
  })

  it("keeps the first record: a duplicate is not an error and is not overwritten", async () => {
    jest
      .spyOn(VerifiedFlashTransfer, "create")
      .mockRejectedValue(Object.assign(new Error("E11000"), { code: 11000 }))

    await expect(
      recordVerifiedFlashTransfer({
        paymentHash: HASH,
        senderWalletId: "other",
        recipientWalletId: "recipient",
        source: "history-pair",
      }),
    ).resolves.toBe(true)
  })

  it("returns other write failures as errors", async () => {
    jest.spyOn(VerifiedFlashTransfer, "create").mockRejectedValue(new Error("down"))

    const result = await recordVerifiedFlashTransfer({
      paymentHash: HASH,
      senderWalletId: "sender",
      recipientWalletId: "recipient",
      source: "send",
    })
    expect(result).toBeInstanceOf(Error)
  })

  it("reads by exact lower-cased hash", async () => {
    const lean = jest.fn().mockResolvedValue({
      paymentHash: HASH.toLowerCase(),
      senderWalletId: "sender",
      recipientWalletId: "recipient",
    })
    const findOne = jest
      .spyOn(VerifiedFlashTransfer, "findOne")
      .mockReturnValue({ lean } as never)

    await expect(findVerifiedFlashTransfer(HASH)).resolves.toEqual({
      paymentHash: HASH.toLowerCase(),
      senderWalletId: "sender",
      recipientWalletId: "recipient",
    })
    expect(findOne.mock.calls[0][0]).toEqual({ paymentHash: { $eq: HASH.toLowerCase() } })
  })
})
