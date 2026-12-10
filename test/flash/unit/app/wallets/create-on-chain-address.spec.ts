jest.mock("@services/ibex/client", () => ({
  __esModule: true,
  default: { generateBitcoinAddress: jest.fn() },
}))
jest.mock("@services/logger", () => {
  const logger = {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
    child: jest.fn(() => logger),
  }
  return { baseLogger: logger }
})
jest.mock("@services/mongoose", () => ({
  WalletsRepository: () => ({
    findById: async (id: string) => ({ id, accountId: "account-id", currency: "USD" }),
  }),
  AccountsRepository: () => ({
    findById: async (id: string) => ({ id, status: "active" }),
  }),
}))

import { ApiError } from "ibex-client"

import { createOnChainAddress } from "@app/wallets/create-on-chain-address"
import { IbexError, UnexpectedIbexResponse } from "@services/ibex/errors"
import { baseLogger } from "@services/logger"

const generate = jest.requireMock("@services/ibex/client").default
  .generateBitcoinAddress as jest.Mock
const warn = baseLogger.warn as jest.Mock
const walletId = "4b1a7f6e-1f2b-4c3d-9e8f-0a1b2c3d4e5f" as WalletId

beforeEach(() => {
  generate.mockReset()
  warn.mockReset()
})

describe("createOnChainAddress", () => {
  it("returns the address and logs nothing when IBEX answers", async () => {
    generate.mockResolvedValue({ address: "bc1qexample" })
    expect(await createOnChainAddress({ walletId })).toBe("bc1qexample")
    expect(generate).toHaveBeenCalledWith(walletId)
    expect(warn).not.toHaveBeenCalled()
  })

  it("returns the IBEX error unchanged and logs only its status and IBEX error text", async () => {
    const err = new IbexError(
      new ApiError(
        Object.assign(new Error("http 400"), {
          status: 400,
          data: { error: "account not found" },
        }),
      ),
    )
    generate.mockResolvedValue(err)
    expect(await createOnChainAddress({ walletId })).toBe(err)
    expect(warn).toHaveBeenCalledWith(
      { walletId, status: 400, error: "account not found" },
      "IBEX could not create an on-chain address",
    )
  })

  it("logs the error name when IBEX gave no error text", async () => {
    const err = new IbexError(new Error("connection reset"))
    generate.mockResolvedValue(err)
    expect(await createOnChainAddress({ walletId })).toBe(err)
    expect(warn).toHaveBeenCalledWith(
      { walletId, status: undefined, error: "Error" },
      "IBEX could not create an on-chain address",
    )
  })

  it("returns UnexpectedIbexResponse and logs when IBEX returns no address", async () => {
    generate.mockResolvedValue({})
    expect(await createOnChainAddress({ walletId })).toBeInstanceOf(
      UnexpectedIbexResponse,
    )
    expect(warn).toHaveBeenCalledWith({ walletId }, "IBEX created no on-chain address")
  })
})
