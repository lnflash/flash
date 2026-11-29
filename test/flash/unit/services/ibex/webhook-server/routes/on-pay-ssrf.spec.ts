jest.mock("@app/cash-wallet-cutover/presentation-for-account", () => ({
  resolveCashWalletPresentationForAccount: jest.fn(),
}))
jest.mock("@app/payment-splits/receive-account", () => ({ hasEnabledSplits: jest.fn() }))
jest.mock("dns", () => ({
  promises: { lookup: jest.fn() },
}))
jest.mock("axios", () => ({
  __esModule: true,
  default: { get: jest.fn() },
}))
jest.mock("@services/ibex/client", () => ({
  __esModule: true,
  default: { decodeLnurl: jest.fn(), invoiceFromHash: jest.fn() },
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
jest.mock("@services/tracing", () => ({
  ...jest.requireActual("@services/tracing"),
  recordExceptionInCurrentSpan: jest.fn(),
}))
jest.mock("@services/mongoose/wallets", () => ({ WalletsRepository: jest.fn() }))
jest.mock("@services/mongoose/zap-request", () => ({ ZapRequestModel: jest.fn() }))
jest.mock("@services/mongoose/lnurl-invoice", () => ({
  LnurlInvoiceModel: { exists: jest.fn(), create: jest.fn() },
}))
jest.mock("@services/mongoose", () => ({ AccountsRepository: jest.fn() }))
jest.mock("@utils", () => ({ extractPaymentHashFromBolt11: jest.fn() }))
jest.mock("@services/ibex/webhook-server/middleware", () => ({
  authenticate: jest.fn(),
  logRequest: jest.fn(),
  validateIbexIp: jest.fn(),
}))

import dns from "dns"

import { Request, Response } from "express"
import axios from "axios"

import { AccountsRepository } from "@services/mongoose"
import { WalletsRepository } from "@services/mongoose/wallets"
import { LnurlInvoiceModel } from "@services/mongoose/lnurl-invoice"
import Ibex from "@services/ibex/client"
import { router } from "@services/ibex/webhook-server/routes/on-pay"
import { recordExceptionInCurrentSpan } from "@services/tracing"
import { resolveCashWalletPresentationForAccount } from "@app/cash-wallet-cutover/presentation-for-account"
import { hasEnabledSplits } from "@app/payment-splits/receive-account"
import { MAX_REDIRECT_HOPS } from "@utils/ssrf-guard"
import { ibexWebhookPaths } from "@services/ibex/webhook-config"
import { extractPaymentHashFromBolt11 } from "@utils"

import {
  clearDevUnsafeModeFlags,
  restoreDevUnsafeModeFlags,
} from "test/flash/helpers/dev-context-env"

const lookup = dns.promises.lookup as jest.Mock
const axiosGet = axios.get as jest.Mock
const decodeLnurl = Ibex.decodeLnurl as jest.Mock
const recordException = recordExceptionInCurrentSpan as jest.Mock

// https-only is a cutover on a live payments path: a wallet whose stored
// lnurlp decodes to http:// was payable before this PR and 502s after it. A
// logger.warn is not a rate anyone can alert on, so every blocked branch has
// to reach the span too — otherwise the blast radius is invisible until users
// report that their Lightning Address stopped working.
const blockedStages = () =>
  recordException.mock.calls.map((c) => c[0].attributes?.["lnurlpay.blocked.stage"])

// The route handler is the last function on the GET /pay/lnurl/:username
// layer (rate-limit/cors/logRequest run ahead of it in production; unit-tested
// separately).
const lnurlHandler = (): ((req: Request, res: Response) => Promise<void>) => {
  const layer = (
    router.stack as unknown as {
      route?: { path: string; stack: { handle: unknown }[] }
    }[]
  )
    .map((l) => l.route)
    .find((r) => r !== undefined && r.path === ibexWebhookPaths.onPay.lnurl)
  if (!layer) throw new Error("lnurl route not mounted")
  return layer.stack[layer.stack.length - 1].handle as (
    req: Request,
    res: Response,
  ) => Promise<void>
}

const makeReq = (): Request =>
  ({
    params: { username: "alice" },
    query: { amount: "1000" },
  }) as unknown as Request

const makeRes = () => {
  const res = {
    status: jest.fn().mockReturnThis(),
    json: jest.fn().mockReturnThis(),
  }
  return res as unknown as Response & { status: jest.Mock; json: jest.Mock }
}

const PUBLIC_ADDR = [{ address: "93.184.216.34", family: 4 }]

describe("GET /pay/lnurl/:username — SSRF guard wiring", () => {
  const savedNetwork = process.env.NETWORK

  beforeEach(() => {
    jest.clearAllMocks()
    // A deployed environment: mainnet AND no unsafe-dev-mode opt-in. The repo's
    // .env (which `make unit-in-ci` sources) sets FLASH_DEV_UNSAFE_MODE, and
    // that flag is half the SSRF guard's dev-context predicate — leaving it
    // set here would silently test the dev escape hatch instead of the guard.
    process.env.NETWORK = "mainnet"
    clearDevUnsafeModeFlags()
    lookup.mockResolvedValue(PUBLIC_ADDR)
    ;(AccountsRepository as jest.Mock).mockReturnValue({
      findByUsername: jest.fn().mockResolvedValue({ defaultWalletId: "w1" }),
    })
    ;(WalletsRepository as jest.Mock).mockReturnValue({
      findById: jest.fn().mockResolvedValue({ lnurlp: "lnurl1usercontrolled" }),
    })
  })

  afterAll(() => {
    if (savedNetwork === undefined) {
      delete process.env.NETWORK
    } else {
      process.env.NETWORK = savedNetwork
    }
    restoreDevUnsafeModeFlags()
  })

  const boundWallet = (type = "checking", activeId = "w1") => {
    ;(AccountsRepository as jest.Mock).mockReturnValue({
      findByUsername: jest
        .fn()
        .mockResolvedValue({ id: "owner", defaultWalletId: "old-default" }),
    })
    ;(resolveCashWalletPresentationForAccount as jest.Mock).mockResolvedValue({
      defaultWalletId: "w1",
      activeSettlementWallet: { id: activeId },
    })
    ;(hasEnabledSplits as jest.Mock).mockResolvedValue(false)
    ;(WalletsRepository as jest.Mock).mockReturnValue({
      findById: jest
        .fn()
        .mockResolvedValue({
          id: activeId,
          accountId: "owner",
          currency: "USDT",
          type,
          lnurlp: "lnurl1test",
        }),
    })
  }

  it("checks the same Flash wallet without issuing an invoice or contacting a provider", async () => {
    boundWallet()
    const req = makeReq()
    req.query = { expectedWalletId: "w1", checkRecipient: "1" }
    const res = makeRes()
    await lnurlHandler()(req, res)
    expect(res.json).toHaveBeenCalledWith({
      recipientWalletId: "w1",
      presentedWalletId: "w1",
      settlementCurrency: "USDT",
    })
    expect(decodeLnurl).not.toHaveBeenCalled()
    expect(axiosGet).not.toHaveBeenCalled()
  })

  it.each([
    ["w2", "checking"],
    ["w1", "external"],
  ])(
    "refuses a conflicting bound recipient %s / %s before invoice issuance",
    async (id, type) => {
      boundWallet(type)
      const req = makeReq()
      req.query.expectedWalletId = id
      const res = makeRes()
      await lnurlHandler()(req, res)
      expect(res.status).toHaveBeenCalledWith(409)
      expect(decodeLnurl).not.toHaveBeenCalled()
    },
  )

  it.each(["split", "cutover", "unavailable"])(
    "refuses a %s receiving route before issuing an invoice",
    async (scenario) => {
      boundWallet()
      if (scenario === "split") (hasEnabledSplits as jest.Mock).mockResolvedValue(true)
      if (scenario === "unavailable")
        (hasEnabledSplits as jest.Mock).mockResolvedValue(new Error())
      if (scenario === "cutover")
        (resolveCashWalletPresentationForAccount as jest.Mock).mockResolvedValue({
          defaultWalletId: "w1",
          activeSettlementWallet: { id: "w2" },
        })
      const req = makeReq()
      req.query.expectedWalletId = "w1"
      const res = makeRes()
      await lnurlHandler()(req, res)
      expect(res.status).toHaveBeenCalledWith(409)
      expect(decodeLnurl).not.toHaveBeenCalled()
    },
  )

  it("attests to the wallet actually used for the returned invoice", async () => {
    boundWallet("checking", "active")
    decodeLnurl.mockResolvedValue({ decodedLnurl: "https://pay.example.com/lnurl" })
    axiosGet
      .mockResolvedValueOnce({
        data: {
          callback: "https://pay.example.com/invoice",
          metadata: '[["text/plain","bound"]]',
        },
      })
      .mockResolvedValueOnce({ data: { pr: "lnbc1invoice" } })
    ;(extractPaymentHashFromBolt11 as jest.Mock).mockReturnValue("ab".repeat(32))
    const req = makeReq()
    req.query.expectedWalletId = "active"
    const res = makeRes()
    await lnurlHandler()(req, res)
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        pr: "lnbc1invoice",
        recipientWalletId: "active",
        presentedWalletId: "w1",
        receiveMetadata: '[["text/plain","bound"]]',
      }),
    )
  })

  it("blocks a user-supplied lnurlp that decodes to cloud metadata — axios is never called", async () => {
    decodeLnurl.mockResolvedValue({
      decodedLnurl: "http://169.254.169.254/latest/meta-data",
    })

    const res = makeRes()
    await lnurlHandler()(makeReq(), res as unknown as Response)

    expect(axiosGet).not.toHaveBeenCalled()
    expect(res.status).toHaveBeenCalledWith(502)
    expect(LnurlInvoiceModel.create).not.toHaveBeenCalled()
    expect(blockedStages()).toEqual(["lnurlp-callback"])
  })

  it("records the http:// cutover on the span, not just in the log", async () => {
    // The concrete regression this PR introduces: plain http was legal for a
    // stored lnurlp until now (the old code was a bare axios.get).
    decodeLnurl.mockResolvedValue({ decodedLnurl: "http://pay.example.com/lnurl" })

    const res = makeRes()
    await lnurlHandler()(makeReq(), res as unknown as Response)

    expect(res.status).toHaveBeenCalledWith(502)
    expect(recordException).toHaveBeenCalledTimes(1)
    const recorded = recordException.mock.calls[0][0]
    expect(recorded.attributes["lnurlpay.blocked"]).toBe(true)
    expect(recorded.attributes["lnurlpay.blocked.stage"]).toBe("lnurlp-callback")
    expect(recorded.attributes["lnurlpay.blocked.username"]).toBe("alice")
    // The reason has to survive onto the span, or the alert says nothing about
    // whether this is the scheme cutover or a genuine SSRF attempt.
    expect(recorded.error.message).toMatch(/scheme http: not allowed/)
  })

  it("blocks a user-supplied lnurlp that decodes to an internal RFC1918 address", async () => {
    decodeLnurl.mockResolvedValue({ decodedLnurl: "https://10.0.0.4/internal" })

    const res = makeRes()
    await lnurlHandler()(makeReq(), res as unknown as Response)

    expect(axiosGet).not.toHaveBeenCalled()
    expect(res.status).toHaveBeenCalledWith(502)
  })

  it("blocks when the first hop is public but the invoice callback points inside", async () => {
    decodeLnurl.mockResolvedValue({ decodedLnurl: "https://pay.example.com/lnurl" })
    axiosGet.mockResolvedValueOnce({ data: { callback: "https://192.168.1.10/invoice" } })

    const res = makeRes()
    await lnurlHandler()(makeReq(), res as unknown as Response)

    expect(axiosGet).toHaveBeenCalledTimes(1) // first hop only
    expect(res.status).toHaveBeenCalledWith(502)
    expect(LnurlInvoiceModel.create).not.toHaveBeenCalled()
    expect(blockedStages()).toEqual(["invoice-callback"])
  })

  it("serves the invoice when both hops validate as public", async () => {
    decodeLnurl.mockResolvedValue({ decodedLnurl: "https://pay.example.com/lnurl" })
    axiosGet
      .mockResolvedValueOnce({
        data: { callback: "https://pay.example.com/invoice" },
      })
      .mockResolvedValueOnce({ data: { pr: "lnbc1invoice", successAction: null } })
    ;(extractPaymentHashFromBolt11 as jest.Mock).mockReturnValue("ab".repeat(32))

    const res = makeRes()
    await lnurlHandler()(makeReq(), res as unknown as Response)

    expect(axiosGet).toHaveBeenCalledTimes(2)
    expect(res.status).not.toHaveBeenCalledWith(502)
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ pr: "lnbc1invoice" }))
    // A clean pay must not report a block, or the alert is unusable.
    expect(recordException).not.toHaveBeenCalled()
    // The amount/comment this route asks for ride in the invoice URL, once.
    // Left on the axios config they would be re-appended to any redirect
    // target that already carried its own `amount`, and a first-wins upstream
    // would quote an amount the payer never requested.
    expect(axiosGet.mock.calls[1][0]).toBe(
      "https://pay.example.com/invoice?amount=1000&comment=Zap+payment",
    )
    expect(axiosGet.mock.calls[1][1].params).toBeUndefined()
  })

  it("blocks a redirect to a literal private IP — the follow-up request is never made", async () => {
    decodeLnurl.mockResolvedValue({ decodedLnurl: "https://pay.example.com/lnurl" })
    axiosGet.mockResolvedValueOnce({
      status: 302,
      headers: { location: "http://169.254.169.254/latest" },
    })

    const res = makeRes()
    await lnurlHandler()(makeReq(), res as unknown as Response)

    expect(axiosGet).toHaveBeenCalledTimes(1) // first hop only — redirect not followed
    expect(res.status).toHaveBeenCalledWith(502)
    expect(LnurlInvoiceModel.create).not.toHaveBeenCalled()
    expect(blockedStages()).toEqual(["redirect-or-connect"])
  })

  // A malformed Location used to escape ssrfFetch as a bare TypeError, so an
  // attacker-chosen host could pick 500 + logger.error over the 502 +
  // logger.warn every other blocked target gets.
  it("answers 502 for a malformed redirect Location, like every other blocked target", async () => {
    decodeLnurl.mockResolvedValue({ decodedLnurl: "https://pay.example.com/lnurl" })
    axiosGet.mockResolvedValueOnce({
      status: 302,
      headers: { location: "http://" },
    })

    const res = makeRes()
    await lnurlHandler()(makeReq(), res as unknown as Response)

    expect(axiosGet).toHaveBeenCalledTimes(1)
    expect(res.status).toHaveBeenCalledWith(502)
    expect(res.status).not.toHaveBeenCalledWith(500)
    expect(blockedStages()).toEqual(["redirect-or-connect"])
  })

  // The guard sets three limits on every hop and only the chain abort used to
  // be translated. A host that streams past the 64KB cap, or that accepts and
  // then goes quiet, came back as a plain AxiosError: 500 + logger.error and
  // no lnurlpay.blocked span, on the same public unauthenticated route where a
  // redirect into the cluster answers 502 + logger.warn. Same wallet owner,
  // same refusal class — the alert has to see all three.
  it.each([
    [
      "a hop that accepts and then goes silent",
      "ECONNABORTED",
      "timeout of 800ms exceeded",
    ],
    [
      "a body past the cap",
      "ERR_BAD_RESPONSE",
      "maxContentLength size of 65536 exceeded",
    ],
  ])("answers 502 and records the block for %s", async (_case, code, message) => {
    decodeLnurl.mockResolvedValue({ decodedLnurl: "https://pay.example.com/lnurl" })
    axiosGet.mockRejectedValueOnce(
      Object.assign(new Error(message), { isAxiosError: true, code }),
    )

    const res = makeRes()
    await lnurlHandler()(makeReq(), res as unknown as Response)

    expect(res.status).toHaveBeenCalledWith(502)
    expect(res.status).not.toHaveBeenCalledWith(500)
    expect(blockedStages()).toEqual(["redirect-or-connect"])
    expect(LnurlInvoiceModel.create).not.toHaveBeenCalled()
  })

  it("re-validates redirect targets with DNS — a public-looking host resolving inside is blocked", async () => {
    decodeLnurl.mockResolvedValue({ decodedLnurl: "https://pay.example.com/lnurl" })
    lookup
      .mockResolvedValueOnce(PUBLIC_ADDR) // initial URL validation
      .mockResolvedValueOnce([{ address: "10.0.0.5", family: 4 }]) // redirect hop
    axiosGet.mockResolvedValueOnce({
      status: 302,
      headers: { location: "https://b.example.com/internal" },
    })

    const res = makeRes()
    await lnurlHandler()(makeReq(), res as unknown as Response)

    expect(axiosGet).toHaveBeenCalledTimes(1) // redirect target never fetched
    expect(res.status).toHaveBeenCalledWith(502)
  })

  it("follows a redirect whose target validates as public and serves the invoice", async () => {
    decodeLnurl.mockResolvedValue({ decodedLnurl: "https://pay.example.com/lnurl" })
    axiosGet
      .mockResolvedValueOnce({
        status: 302,
        headers: { location: "https://cdn.example.com/lnurl2" },
      })
      .mockResolvedValueOnce({
        data: { callback: "https://pay.example.com/invoice" },
      })
      .mockResolvedValueOnce({ data: { pr: "lnbc1invoice", successAction: null } })
    ;(extractPaymentHashFromBolt11 as jest.Mock).mockReturnValue("ab".repeat(32))

    const res = makeRes()
    await lnurlHandler()(makeReq(), res as unknown as Response)

    expect(axiosGet).toHaveBeenCalledTimes(3)
    expect(res.status).not.toHaveBeenCalledWith(502)
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ pr: "lnbc1invoice" }))
  })

  it("returns 502 when a public redirect chain exceeds the hop limit", async () => {
    decodeLnurl.mockResolvedValue({ decodedLnurl: "https://pay.example.com/lnurl" })
    // Every hop is a public 302 — the loop must still terminate.
    axiosGet.mockResolvedValue({
      status: 302,
      headers: { location: "https://cdn.example.com/next" },
    })

    const res = makeRes()
    await lnurlHandler()(makeReq(), res as unknown as Response)

    expect(axiosGet).toHaveBeenCalledTimes(MAX_REDIRECT_HOPS + 1)
    expect(res.status).toHaveBeenCalledWith(502)
    expect(LnurlInvoiceModel.create).not.toHaveBeenCalled()
  })
})
