import { RepositoryError } from "@domain/errors"
import {
  closeLnSendAttempt,
  findLnSend,
  markLnSendSettled,
  noteLnSendRead,
  openLnSendAttempt,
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
const dropLastRead = { lastReadStatus: "", lastReadAt: "" }

const stubUpdate = (matchedCount = 1) =>
  jest
    .spyOn(InternalTransferInvoice, "updateOne")
    .mockResolvedValue({ matchedCount } as never)
const failUpdate = () =>
  jest
    .spyOn(InternalTransferInvoice, "updateOne")
    .mockRejectedValue(new Error("mongo down") as never)

afterEach(() => jest.restoreAllMocks())

describe("openLnSendAttempt", () => {
  it("counts the attempt on the sender's own marker and drops the remembered read", async () => {
    const updateOne = stubUpdate()
    await expect(openLnSendAttempt(key)).resolves.toBe(true)
    expect(updateOne).toHaveBeenCalledWith(ownMarker, {
      $inc: { openAttempts: 1 },
      $unset: dropLastRead,
    })
  })

  it("is false when there is no marker", async () => {
    stubUpdate(0)
    await expect(openLnSendAttempt(key)).resolves.toBe(false)
  })

  it("returns a repository error when the write fails", async () => {
    failUpdate()
    await expect(openLnSendAttempt(key)).resolves.toBeInstanceOf(RepositoryError)
  })
})

describe("closeLnSendAttempt", () => {
  it("adds the transaction the attempt became, keeping earlier ones", async () => {
    const updateOne = stubUpdate()
    await expect(closeLnSendAttempt({ ...key, ibexTransactionId: "tx-2" })).resolves.toBe(
      true,
    )
    expect(updateOne).toHaveBeenCalledWith(ownMarker, {
      $inc: { openAttempts: -1 },
      $addToSet: { ibexTransactionIds: "tx-2" },
      $unset: dropLastRead,
    })
  })

  it("closes a refused attempt without a transaction", async () => {
    const updateOne = stubUpdate()
    await closeLnSendAttempt(key)
    expect(updateOne).toHaveBeenCalledWith(ownMarker, {
      $inc: { openAttempts: -1 },
      $unset: dropLastRead,
    })
  })

  it("returns a repository error when the write fails", async () => {
    failUpdate()
    await expect(closeLnSendAttempt(key)).resolves.toBeInstanceOf(RepositoryError)
  })
})

describe("findLnSend", () => {
  const stubFindOne = (result: Promise<unknown>) =>
    jest
      .spyOn(InternalTransferInvoice, "findOne")
      .mockReturnValue({ lean: jest.fn().mockReturnValue(result) } as never)

  it("reads the sender's own marker only", async () => {
    const at = new Date()
    const findOne = stubFindOne(
      Promise.resolve({
        ibexTransactionIds: ["tx-1", "tx-2"],
        openAttempts: 1,
        sendStatus: "success",
        lastReadStatus: "pending",
        lastReadAt: at,
      }),
    )
    await expect(findLnSend(key)).resolves.toStrictEqual({
      ibexTransactionIds: ["tx-1", "tx-2"],
      openAttempts: 1,
      settled: true,
      lastRead: { status: "pending", at },
    })
    expect((findOne.mock.calls[0] as unknown[])[0]).toStrictEqual(ownMarker)
  })

  it("maps a marker with nothing noted on it", async () => {
    stubFindOne(Promise.resolve({}))
    await expect(findLnSend(key)).resolves.toStrictEqual({
      ibexTransactionIds: [],
      openAttempts: 0,
      settled: false,
      lastRead: undefined,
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

describe("markLnSendSettled", () => {
  it("stores success on the sender's own marker", async () => {
    const updateOne = stubUpdate()
    await expect(markLnSendSettled(key)).resolves.toBe(true)
    expect(updateOne).toHaveBeenCalledWith(ownMarker, {
      $set: { sendStatus: "success" },
      $unset: dropLastRead,
    })
  })
})

describe("noteLnSendRead", () => {
  const at = new Date()
  const read = {
    ...key,
    status: "failed" as const,
    at,
    readFrom: { ibexTransactionIds: ["tx-1"], openAttempts: 0 },
  }

  it("remembers the answer only while the attempts it was read from still stand", async () => {
    const updateOne = stubUpdate()
    await expect(noteLnSendRead(read)).resolves.toBe(true)
    expect(updateOne).toHaveBeenCalledWith(
      {
        ...ownMarker,
        ibexTransactionIds: { $eq: ["tx-1"] },
        openAttempts: { $eq: 0 },
      },
      { $set: { lastReadStatus: "failed", lastReadAt: at } },
    )
  })

  it("returns a repository error when the write fails", async () => {
    failUpdate()
    await expect(noteLnSendRead(read)).resolves.toBeInstanceOf(RepositoryError)
  })
})
