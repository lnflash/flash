import { RepositoryError } from "@domain/errors"
import { listInternalTransferInvoices } from "@services/mongoose/internal-transfer-invoices"
import { InternalTransferInvoice } from "@services/mongoose/schema"

// The receive-side ambiguity guard in flash-counterparty relies on this read
// returning EVERY marker for the hash, whoever sent it and whatever its origin.
const HASH = "AB".repeat(32)

const stubFind = (result: Promise<unknown>) => {
  const lean = jest.fn().mockReturnValue(result)
  const limit = jest.fn().mockReturnValue({ lean })
  const find = jest
    .spyOn(InternalTransferInvoice, "find")
    .mockReturnValue({ limit } as never)
  return { find, limit, lean }
}

describe("listInternalTransferInvoices", () => {
  afterEach(() => jest.restoreAllMocks())

  it("matches the lower-cased hash only, with no origin or sender filter, capped at 10", async () => {
    const { find, limit } = stubFind(Promise.resolve([]))

    await listInternalTransferInvoices(HASH)

    expect(find).toHaveBeenCalledTimes(1)
    expect((find.mock.calls[0] as unknown[])[0]).toStrictEqual({
      paymentHash: { $eq: HASH.toLowerCase() },
    })
    expect(limit).toHaveBeenCalledWith(10)
  })

  it("returns markers of every origin, mapping null wallet ids to undefined", async () => {
    stubFind(
      Promise.resolve([
        {
          paymentHash: HASH.toLowerCase(),
          senderWalletId: "alice",
          recipientWalletId: "bob",
          origin: "intraledger",
        },
        {
          paymentHash: HASH.toLowerCase(),
          senderWalletId: "mallory",
          recipientWalletId: null,
          origin: "ln-send",
        },
        {
          paymentHash: HASH.toLowerCase(),
          senderWalletId: null,
          recipientWalletId: "bob",
          origin: "cutover",
        },
      ]),
    )

    await expect(listInternalTransferInvoices(HASH)).resolves.toStrictEqual([
      {
        paymentHash: HASH.toLowerCase(),
        senderWalletId: "alice",
        recipientWalletId: "bob",
        origin: "intraledger",
      },
      {
        paymentHash: HASH.toLowerCase(),
        senderWalletId: "mallory",
        recipientWalletId: undefined,
        origin: "ln-send",
      },
      {
        paymentHash: HASH.toLowerCase(),
        senderWalletId: undefined,
        recipientWalletId: "bob",
        origin: "cutover",
      },
    ])
  })

  it("returns an empty list when no marker is live", async () => {
    stubFind(Promise.resolve([]))

    await expect(listInternalTransferInvoices(HASH)).resolves.toEqual([])
  })

  it("returns a RepositoryError when the read fails", async () => {
    stubFind(Promise.reject(new Error("connection reset")))

    const result = await listInternalTransferInvoices(HASH)
    expect(result).toBeInstanceOf(RepositoryError)
  })
})
