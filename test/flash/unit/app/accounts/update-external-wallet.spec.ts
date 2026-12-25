const mockRecordAbuseStrike = jest.fn()
jest.mock("@app/accounts/record-abuse-strike", () => ({
  AbuseStrikeReasons: {
    internalTarget: "internal-target",
    internalService: "internal-service",
  },
  recordAbuseStrike: (args: unknown) => mockRecordAbuseStrike(args),
}))
jest.mock("dns", () => ({
  __esModule: true,
  default: { promises: { lookup: jest.fn() } },
}))
const mockUpsertExternal = jest.fn()
jest.mock("@services/mongoose", () => ({
  WalletsRepository: () => ({ upsertExternal: mockUpsertExternal }),
}))
const mockDecodeLnurl = jest.fn()
jest.mock("@services/ibex/client", () => ({
  __esModule: true,
  default: { decodeLnurl: (args: unknown) => mockDecodeLnurl(args) },
}))
jest.mock("@services/logger", () => ({ baseLogger: { warn: jest.fn() } }))

import dns from "dns"

import { updateExternalWallet } from "@app/accounts/update-external-wallet"
import { InvalidLnurlError } from "@domain/errors"

import {
  clearDevUnsafeModeFlags,
  restoreDevUnsafeModeFlags,
} from "test/flash/helpers/dev-context-env"

const lookup = dns.promises.lookup as unknown as jest.Mock
const accountId = "64df1a2b3c4d5e6f78901234" as AccountId
const update = () => updateExternalWallet({ accountId, lnurlp: "lnurl1abc" })

describe("updateExternalWallet", () => {
  const savedNetwork = process.env.NETWORK

  beforeEach(() => {
    jest.clearAllMocks()
    process.env.NETWORK = "mainnet"
    clearDevUnsafeModeFlags()
    lookup.mockResolvedValue([{ address: "93.184.216.34", family: 4 }])
    mockUpsertExternal.mockResolvedValue({ id: "wallet" })
  })

  afterAll(() => {
    if (savedNetwork === undefined) delete process.env.NETWORK
    else process.env.NETWORK = savedNetwork
    restoreDevUnsafeModeFlags()
  })

  it.each([
    "https://127.0.0.1:4001/graphql",
    "https://localhost/x",
    "https://[::1]/x",
    "https://localhost./x",
  ])("refuses %s and strikes the account", async (decodedLnurl) => {
    mockDecodeLnurl.mockResolvedValue({ decodedLnurl })

    expect(await update()).toBeInstanceOf(InvalidLnurlError)
    expect(mockUpsertExternal).not.toHaveBeenCalled()
    expect(mockRecordAbuseStrike).toHaveBeenCalledWith({
      accountId,
      reason: "internal-target",
    })
  })

  it.each([
    "https://169.254.169.254/latest/meta-data",
    "http://169.254.169.254/latest/meta-data",
    "http://graphql-admin.flash.svc.cluster.local:4001/graphql",
    "https://kubernetes.default.svc/api",
    "https://0x7f000001/x",
  ])("refuses %s with a strike that locks at once", async (decodedLnurl) => {
    mockDecodeLnurl.mockResolvedValue({ decodedLnurl })

    expect(await update()).toBeInstanceOf(InvalidLnurlError)
    expect(mockUpsertExternal).not.toHaveBeenCalled()
    expect(mockRecordAbuseStrike).toHaveBeenCalledWith({
      accountId,
      reason: "internal-service",
    })
  })

  it("refuses a public name that resolves inside, without a strike", async () => {
    mockDecodeLnurl.mockResolvedValue({ decodedLnurl: "https://rebind.example.com" })
    lookup.mockResolvedValue([{ address: "10.0.0.5", family: 4 }])

    expect(await update()).toBeInstanceOf(InvalidLnurlError)
    expect(mockUpsertExternal).not.toHaveBeenCalled()
    expect(mockRecordAbuseStrike).not.toHaveBeenCalled()
  })

  it("does not strike a public address that is only plain http", async () => {
    mockDecodeLnurl.mockResolvedValue({ decodedLnurl: "http://pay.example.com/lnurl" })

    expect(await update()).toEqual({ id: "wallet" })
    expect(mockRecordAbuseStrike).not.toHaveBeenCalled()
  })

  it("saves a public address", async () => {
    mockDecodeLnurl.mockResolvedValue({ decodedLnurl: "https://breez.example.com/p" })

    expect(await update()).toEqual({ id: "wallet" })
  })

  it("saves when IBEX can't decode it or DNS fails: the pay route checks again", async () => {
    mockDecodeLnurl.mockResolvedValueOnce(new Error("ibex down"))
    expect(await update()).toEqual({ id: "wallet" })

    mockDecodeLnurl.mockResolvedValueOnce({ decodedLnurl: "https://x.example.com" })
    lookup.mockRejectedValueOnce(new Error("SERVFAIL"))
    expect(await update()).toEqual({ id: "wallet" })
    expect(mockRecordAbuseStrike).not.toHaveBeenCalled()
  })
})
