import { RepositoryError } from "@domain/errors"
import {
  findLnSend,
  recordLnSendTransaction,
  storeLnSendFinalStatus,
} from "@services/mongoose/internal-transfer-invoices"
import { InternalTransferInvoice } from "@services/mongoose/schema"

// getLnSendStatus ties a payment-status read to the wallet that sent the
// payment through these, so each must filter on the sender and the ln-send
// origin, never on the hash alone.
const HASH = "AB".repeat(32)
const key = { paymentHash: HASH, senderWalletId: "alice" }
const ownMarker = {
  paymentHash: { $eq: HASH.toLowerCase() },
  senderWalletId: { $eq: "alice" },
  origin: { $eq: "ln-send" },
}

afterEach(() => jest.restoreAllMocks())

describe("recordLnSendTransaction", () => {
  it("sets the transaction on the sender's own marker and forgets an older outcome", async () => {
    const updateOne = jest
      .spyOn(InternalTransferInvoice, "updateOne")
      .mockResolvedValue({ matchedCount: 1 } as never)

    await expect(
      recordLnSendTransaction({ ...key, ibexTransactionId: "tx-2" }),
    ).resolves.toBe(true)
    expect(updateOne).toHaveBeenCalledWith(ownMarker, {
      $set: { ibexTransactionId: "tx-2" },
      $unset: { sendStatus: "" },
    })
  })

  it("is false when there is no marker", async () => {
    jest
      .spyOn(InternalTransferInvoice, "updateOne")
      .mockResolvedValue({ matchedCount: 0 } as never)
    await expect(
      recordLnSendTransaction({ ...key, ibexTransactionId: "tx-2" }),
    ).resolves.toBe(false)
  })

  it("returns a repository error when the write fails", async () => {
    jest
      .spyOn(InternalTransferInvoice, "updateOne")
      .mockRejectedValue(new Error("mongo down") as never)
    await expect(
      recordLnSendTransaction({ ...key, ibexTransactionId: "tx-2" }),
    ).resolves.toBeInstanceOf(RepositoryError)
  })
})

describe("findLnSend", () => {
  const stubFindOne = (result: Promise<unknown>) =>
    jest
      .spyOn(InternalTransferInvoice, "findOne")
      .mockReturnValue({ lean: jest.fn().mockReturnValue(result) } as never)

  it("reads the sender's own marker only", async () => {
    const findOne = stubFindOne(
      Promise.resolve({ ibexTransactionId: "tx-1", sendStatus: "failed" }),
    )
    await expect(findLnSend(key)).resolves.toStrictEqual({
      ibexTransactionId: "tx-1",
      sendStatus: "failed",
    })
    expect((findOne.mock.calls[0] as unknown[])[0]).toStrictEqual(ownMarker)
  })

  it("maps a marker with nothing noted on it", async () => {
    stubFindOne(Promise.resolve({ ibexTransactionId: null, sendStatus: null }))
    await expect(findLnSend(key)).resolves.toStrictEqual({
      ibexTransactionId: undefined,
      sendStatus: undefined,
    })
  })

  it("is null when this sender has no marker", async () => {
    stubFindOne(Promise.resolve(null))
    await expect(findLnSend(key)).resolves.toBeNull()
  })

  it("returns a repository error when the read fails", async () => {
    stubFindOne(Promise.reject(new Error("mongo down")))
    await expect(findLnSend(key)).resolves.toBeInstanceOf(RepositoryError)
  })
})

describe("storeLnSendFinalStatus", () => {
  it("stores the outcome only on the attempt it was read from", async () => {
    const updateOne = jest
      .spyOn(InternalTransferInvoice, "updateOne")
      .mockResolvedValue({ matchedCount: 1 } as never)

    await expect(
      storeLnSendFinalStatus({ ...key, ibexTransactionId: "tx-1", sendStatus: "failed" }),
    ).resolves.toBe(true)
    expect(updateOne).toHaveBeenCalledWith(
      { ...ownMarker, ibexTransactionId: { $eq: "tx-1" } },
      { $set: { sendStatus: "failed" } },
    )
  })

  it("returns a repository error when the write fails", async () => {
    jest
      .spyOn(InternalTransferInvoice, "updateOne")
      .mockRejectedValue(new Error("mongo down") as never)
    await expect(
      storeLnSendFinalStatus({
        ...key,
        ibexTransactionId: "tx-1",
        sendStatus: "success",
      }),
    ).resolves.toBeInstanceOf(RepositoryError)
  })
})
