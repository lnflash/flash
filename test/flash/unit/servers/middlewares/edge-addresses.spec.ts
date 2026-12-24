import { Request, Response } from "express"

import { UnknownRepositoryError } from "@domain/errors"
import { edgeAddressesHandler } from "@servers/middlewares/edge-addresses"

const mockGet = jest.fn()
jest.mock("@app/accounts/edge-addresses", () => ({
  getEdgeAddresses: (ask: string[]) => mockGet(ask),
}))
jest.mock("@services/logger", () => ({ baseLogger: { error: jest.fn() } }))

const call = async (query: Record<string, unknown>) => {
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn() }
  await edgeAddressesHandler({ query } as unknown as Request, res as unknown as Response)
  return res
}

describe("GET /edge/addresses", () => {
  beforeEach(() => mockGet.mockReset())

  it("answers with the list", async () => {
    const list = { locked: [], customers: ["203.0.113.7"] }
    mockGet.mockResolvedValue(list)

    const res = await call({ ask: "203.0.113.7,203.0.113.8" })

    expect(mockGet).toHaveBeenCalledWith(["203.0.113.7", "203.0.113.8"])
    expect(res.json).toHaveBeenCalledWith(list)
    expect(res.status).not.toHaveBeenCalled()
  })

  it("answers 503 on a fault, so the guard does not read it as an empty list", async () => {
    mockGet.mockResolvedValue(new UnknownRepositoryError("down"))
    expect((await call({})).status).toHaveBeenCalledWith(503)

    mockGet.mockRejectedValue(new Error("boom"))
    expect((await call({})).status).toHaveBeenCalledWith(503)
  })

  it("refuses a very long question", async () => {
    const res = await call({ ask: Array(51).fill("203.0.113.7").join(",") })
    expect(res.status).toHaveBeenCalledWith(400)
    expect(mockGet).not.toHaveBeenCalled()
  })
})
