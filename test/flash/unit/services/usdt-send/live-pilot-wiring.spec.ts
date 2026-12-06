import { readFileSync } from "fs"
import { join } from "path"

import { PUBLIC_USDT_SEND_STATUSES, USDT_SEND_ERROR_CODES } from "@app/usdt-send/send"

// USDT Send live TEST pilot wiring, with zero external calls: the IBEX
// adapter's fee request, the live Mongo schema's indexes, and the public
// GraphQL schema file.

const mockFee = jest.fn()
jest.mock("@services/ibex/client", () => ({
  __esModule: true,
  default: {
    getCryptoSendFeeEstimate: (...a: unknown[]) => mockFee(...a),
  },
}))

import { ibexLiveUsdtSendPort } from "@services/usdt-send/ibex-live-adapter"
import {
  LIVE_UNIQUE_PATHS,
  UsdtSendLiveDailyRecord,
  UsdtSendQuoteRecord,
  UsdtSendRecord,
} from "@services/usdt-send/store"

describe("IBEX live adapter: fee estimate", () => {
  beforeEach(() => mockFee.mockReset())

  it.each([
    [1_000_000n, "1"],
    [7_370_000n, "7.37"],
    [25_000_000n, "25"],
    [1_000_001n, "1.000001"],
  ])("asks for %p micro as amount=%s and returns the bytes untouched", async (m, d) => {
    const raw = new TextEncoder().encode('{"feeAmount":0.167572,"currencyId":29}')
    mockFee.mockResolvedValue(raw)
    const out = await ibexLiveUsdtSendPort().feeEstimate({
      sendInfoId: "si-1",
      amountMicro: m,
    })
    expect(mockFee).toHaveBeenCalledWith("si-1", d)
    expect(out).toBe(raw)
  })
})

describe("live Mongo schema: the indexes money safety relies on", () => {
  const indexes = (model: { schema: { indexes(): unknown[] } }) =>
    model.schema.indexes() as [Record<string, number>, Record<string, unknown>][]

  it.each(LIVE_UNIQUE_PATHS)("%s is a unique partial index over strings", (path) => {
    const found = indexes(UsdtSendRecord).find(([keys]) => Object.keys(keys)[0] === path)
    expect(found).toBeDefined()
    expect(found![1]).toMatchObject({
      unique: true,
      partialFilterExpression: { [path]: { $type: "string" } },
    })
  })

  it("keeps the open-transfer lock in the list", () => {
    expect(LIVE_UNIQUE_PATHS).toContain("live.openLock")
  })

  it("keeps the approval and quote uniqueness and one send-info per quote", () => {
    const sends = indexes(UsdtSendRecord).map(([k, o]) => [Object.keys(k).join(","), o])
    expect(sends).toEqual(
      expect.arrayContaining([
        ["accountId,idempotencyKey", expect.objectContaining({ unique: true })],
        ["quoteId", expect.objectContaining({ unique: true })],
        ["providerTransactionId", expect.objectContaining({ unique: true })],
      ]),
    )
    const quotes = indexes(UsdtSendQuoteRecord).map(([k, o]) => [
      Object.keys(k).join(","),
      o,
    ])
    expect(quotes).toEqual(
      expect.arrayContaining([
        ["live.sendInfoId", expect.objectContaining({ unique: true })],
      ]),
    )
    expect(UsdtSendLiveDailyRecord.modelName).toBe("UsdtSendLiveDaily")
  })
})

describe("public GraphQL schema file matches the service", () => {
  const sdl = readFileSync(
    join(__dirname, "../../../../../src/graphql/public/schema.graphql"),
    "utf8",
  )
  const enumValues = (name: string) => {
    const m = new RegExp(`enum ${name} \\{([^}]*)\\}`).exec(sdl)
    return (m?.[1] ?? "")
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean)
      .sort()
  }

  it("lists every public status, including REFUNDED", () => {
    expect(enumValues("UsdtSendStatus")).toEqual([...PUBLIC_USDT_SEND_STATUSES].sort())
  })

  it("lists every error code", () => {
    expect(enumValues("UsdtSendErrorCode")).toEqual([...USDT_SEND_ERROR_CODES].sort())
  })

  it("declares the recovery query", () => {
    expect(sdl).toContain("usdtSendByQuote(quoteId: ID!): UsdtSendPayload")
  })
})
