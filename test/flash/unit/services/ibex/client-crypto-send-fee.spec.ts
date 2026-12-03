// USDT Send E2: GET /crypto/send/infos/{id}/fee needs `amount` as a decimal in
// the currency (1 for 1 USDT) and its exact bytes are the evidence. No network:
// fetch and the IBEX SDK are test doubles.
const mockGetAccessToken = jest.fn()
const mockFetch = jest.fn()

global.fetch = mockFetch as unknown as typeof fetch

jest.mock("@services/ibex/cache", () => ({
  Redis: { get: jest.fn(), set: jest.fn(), delete: jest.fn() },
}))

jest.mock("@services/ibex/webhook-server", () => ({
  __esModule: true,
  default: {
    endpoints: {
      onReceive: { invoice: "x", lnurl: "x", onchain: "x" },
      onPay: { invoice: "x", lnurl: "x", onchain: "x" },
    },
    secret: "test-secret",
  },
}))

jest.mock("ibex-client", () => ({
  ...jest.requireActual("ibex-client"),
  __esModule: true,
  default: jest.fn().mockImplementation(() => ({
    authentication: {
      storage: {
        getAccessToken: (...args: unknown[]) => mockGetAccessToken(...args),
        setAccessToken: jest.fn(),
        setRefreshToken: jest.fn(),
      },
    },
  })),
  IbexUrls: {
    sandbox: {
      authDomain: "https://auth.sandbox.example",
      audience: "https://api.sandbox.example",
      hubUrl: "https://api.sandbox.example",
    },
    production: {
      authDomain: "https://auth.production.example",
      audience: "https://api.production.example",
      hubUrl: "https://api.production.example",
    },
  },
}))

import Ibex from "@services/ibex/client"

const recorded = '{"feeAmount":0.16776600000000003,"currencyId":29}'

describe("Ibex.getCryptoSendFeeEstimate", () => {
  beforeEach(() => {
    mockFetch.mockReset()
    mockGetAccessToken.mockResolvedValue("Bearer test-token")
  })

  it("sends amount as an IBEX decimal and returns the exact response bytes", async () => {
    mockFetch.mockResolvedValue(new Response(recorded, { status: 200 }))
    const out = await Ibex.getCryptoSendFeeEstimate("si/1", "1")
    expect(new TextDecoder().decode(out)).toBe(recorded)
    const [url, init] = mockFetch.mock.calls[0]
    const u = new URL(url)
    expect(u.pathname).toBe("/crypto/send/infos/si%2F1/fee")
    expect(u.searchParams.get("amount")).toBe("1")
    expect(init).toMatchObject({ method: "GET", redirect: "error" })
    expect(init.headers).toEqual({ Authorization: "Bearer test-token" })
  })

  it.each(["1000000", "7.37"])(
    "passes a valid decimal %s through unchanged",
    async (a) => {
      mockFetch.mockResolvedValue(new Response(recorded, { status: 200 }))
      await Ibex.getCryptoSendFeeEstimate("si-1", a)
      expect(new URL(mockFetch.mock.calls[0][0]).searchParams.get("amount")).toBe(a)
    },
  )

  it.each(["", "1e6", "-1", "1.0000001", "01", "1,5"])(
    "refuses a non-decimal amount %p before calling IBEX",
    async (a) => {
      await expect(Ibex.getCryptoSendFeeEstimate("si-1", a)).rejects.toThrow(
        "plain decimal",
      )
      expect(mockFetch).not.toHaveBeenCalled()
    },
  )

  it("throws on an error status and on an oversized body", async () => {
    mockFetch.mockResolvedValue(new Response("missing amount", { status: 400 }))
    await expect(Ibex.getCryptoSendFeeEstimate("si-1", "1")).rejects.toThrow("400")
    mockFetch.mockResolvedValue(new Response("x".repeat(16_385), { status: 200 }))
    await expect(Ibex.getCryptoSendFeeEstimate("si-1", "1")).rejects.toThrow("too large")
  })
})
