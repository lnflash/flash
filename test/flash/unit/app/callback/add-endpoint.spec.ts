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
jest.mock("@config", () => ({ getCallbackServiceConfig: () => ({ secret: "s" }) }))
const mockAddEndpoint = jest.fn()
const mockGetEndpointSecret = jest.fn()
jest.mock("@services/svix", () => ({
  CallbackService: () => ({
    addEndpoint: mockAddEndpoint,
    getEndpointSecret: mockGetEndpointSecret,
  }),
}))
jest.mock("@services/logger", () => ({
  baseLogger: { warn: jest.fn(), error: jest.fn() },
}))

import dns from "dns"

import { addEndpoint } from "@app/callback"
import { InvalidUrlError } from "@domain/callback/errors"

import {
  clearDevUnsafeModeFlags,
  restoreDevUnsafeModeFlags,
} from "test/flash/helpers/dev-context-env"

const lookup = dns.promises.lookup as unknown as jest.Mock
const accountId = "64df1a2b3c4d5e6f78901234" as AccountId
const accountUuid = "5f0d9a1e-6c1b-4b0e-9a53-0d6f1f7f0c11" as AccountUuid
const add = (url: string, maxStrikeMode?: "log-only") =>
  addEndpoint({ accountId, accountUuid, url, maxStrikeMode })

describe("addEndpoint", () => {
  const savedNetwork = process.env.NETWORK

  beforeEach(() => {
    jest.clearAllMocks()
    process.env.NETWORK = "mainnet"
    clearDevUnsafeModeFlags()
    lookup.mockResolvedValue([{ address: "93.184.216.34", family: 4 }])
    mockAddEndpoint.mockResolvedValue({ id: "ep_1" })
    mockGetEndpointSecret.mockResolvedValue("whsec_1")
  })

  afterAll(() => {
    if (savedNetwork === undefined) delete process.env.NETWORK
    else process.env.NETWORK = savedNetwork
    restoreDevUnsafeModeFlags()
  })

  it.each([
    "http://graphql-admin.flash.svc.cluster.local:4001/graphql",
    "https://kubernetes.default.svc/api",
    "https://graphql-admin.flash:4001/hook",
    "http://169.254.169.254/latest/meta-data",
    "http://0x7f000001:4001/hook",
    "http://2130706433/hook",
    "http://user@127.1/hook",
    "http://[::ffff:127.0.0.1]:4001/hook",
  ])("refuses %s and strikes the account", async (url) => {
    expect(await add(url)).toBeInstanceOf(InvalidUrlError)
    expect(mockAddEndpoint).not.toHaveBeenCalled()
    expect(mockRecordAbuseStrike).toHaveBeenCalledWith({
      accountId,
      reason: "internal-service",
      maxMode: undefined,
    })
  })

  it("caps the strike for an API key", async () => {
    await add("http://169.254.169.254/", "log-only")

    expect(mockRecordAbuseStrike).toHaveBeenCalledWith(
      expect.objectContaining({ maxMode: "log-only" }),
    )
  })

  it.each([
    "http://localhost:3000/hook",
    "https://127.0.0.1:4001/hook",
    "http://192.168.1.20/hook",
    "HTTP://LOCALHOST:3000/hook",
    "http://[::1]:3000/hook",
  ])("refuses %s, and that strike never locks: it can be a mistake", async (url) => {
    expect(await add(url)).toBeInstanceOf(InvalidUrlError)
    expect(mockAddEndpoint).not.toHaveBeenCalled()
    expect(mockRecordAbuseStrike).toHaveBeenCalledWith({
      accountId,
      reason: "internal-target",
      maxMode: "log-only",
    })
  })

  it("refuses a plain-http public name that resolves inside", async () => {
    lookup.mockResolvedValue([{ address: "10.245.0.9", family: 4 }])

    expect(await add("http://rebind.example.com/")).toBeInstanceOf(InvalidUrlError)
    expect(mockAddEndpoint).not.toHaveBeenCalled()
    expect(mockRecordAbuseStrike).toHaveBeenCalledWith(
      expect.objectContaining({ maxMode: "log-only" }),
    )
  })

  it.each(["https://shop.example.com/hook", "http://shop.example.com/hook"])(
    "still adds %s, unchanged",
    async (url) => {
      expect(await add(url)).toEqual({ id: "ep_1", signingSecret: "whsec_1" })
      expect(mockAddEndpoint).toHaveBeenCalledWith({ accountUuid, url })
      expect(mockRecordAbuseStrike).not.toHaveBeenCalled()
    },
  )

  it("still adds an address whose name can't be looked up right now", async () => {
    lookup.mockRejectedValue(new Error("SERVFAIL"))

    expect(await add("https://shop.example.com/hook")).toEqual({
      id: "ep_1",
      signingSecret: "whsec_1",
    })
  })

  it("reports the endpoint as added when its signing secret can't be read", async () => {
    mockGetEndpointSecret.mockResolvedValue(new Error("502"))

    expect(await add("https://shop.example.com/hook")).toEqual({ id: "ep_1" })
    expect(mockGetEndpointSecret).toHaveBeenCalledWith({
      accountUuid,
      endpointId: "ep_1",
    })
  })
})
