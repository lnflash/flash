import { RepositoryError } from "@domain/errors"
import { hasInternalTransferInvoice } from "@services/mongoose/internal-transfer-invoices"
import { InternalTransferInvoice } from "@services/mongoose/schema"

// getLnSendStatus ties a payment-status read to the wallet that sent the
// payment through this lookup, so it must filter on the sender and the origin,
// never on the hash alone.
const HASH = "AB".repeat(32)
const args = { paymentHash: HASH, senderWalletId: "alice", origin: "ln-send" } as const

describe("hasInternalTransferInvoice", () => {
  afterEach(() => jest.restoreAllMocks())

  it("matches the lower-cased hash, the sender and the origin", async () => {
    const exists = jest
      .spyOn(InternalTransferInvoice, "exists")
      .mockResolvedValue({ _id: "row" } as never)

    await expect(hasInternalTransferInvoice(args)).resolves.toBe(true)
    expect(exists).toHaveBeenCalledWith({
      paymentHash: { $eq: HASH.toLowerCase() },
      senderWalletId: { $eq: "alice" },
      origin: { $eq: "ln-send" },
    })
  })

  it("is false when this sender has no marker", async () => {
    jest.spyOn(InternalTransferInvoice, "exists").mockResolvedValue(null as never)
    await expect(hasInternalTransferInvoice(args)).resolves.toBe(false)
  })

  it("returns a repository error when the read fails", async () => {
    jest
      .spyOn(InternalTransferInvoice, "exists")
      .mockRejectedValue(new Error("mongo down") as never)
    await expect(hasInternalTransferInvoice(args)).resolves.toBeInstanceOf(
      RepositoryError,
    )
  })
})
