/**
 * POST /nostr/accounts over real HTTP: the route as trigger-routes.ts mounts
 * it, with its own JSON parser and error handler. Only the use case is mocked.
 */
import { Server } from "http"
import { AddressInfo } from "net"
import { brotliCompressSync, deflateSync, gzipSync } from "zlib"

import express, { Request, Response } from "express"

import { UnknownRepositoryError } from "@domain/errors"
import {
  nostrAccountsHandler,
  nostrAccountsRoute,
} from "@servers/middlewares/nostr-accounts"

const mockLookup = jest.fn()
jest.mock("@app/accounts/nostr-accounts", () => ({
  getNostrAccounts: (pubkeys: string[]) => mockLookup(pubkeys),
}))

const mockInfo = jest.fn()
const mockWarn = jest.fn()
const mockError = jest.fn()
jest.mock("@services/logger", () => ({
  baseLogger: {
    child: () => ({
      info: (...args: unknown[]) => mockInfo(...args),
      warn: (...args: unknown[]) => mockWarn(...args),
      error: (...args: unknown[]) => mockError(...args),
    }),
  },
}))

const ALICE = "3bf0c63fcb93463407af97a5e5ee64fa883d107ef9e558472c4eb9aaaefa459d"
const BOB = "7e7e9c42a91bfef19fa929e5fda1b72e0ebc1a4c1141673e2794234d86addf4e"

const known = {
  known: true,
  account: "5a9f6f45-0a3a-4b0a-9f3e-1e0f9b1b1b1b",
  status: "active",
  active: true,
  level: 1,
  createdAt: "2026-03-01T12:00:00.000Z",
  lockedAt: null,
}

// What the use case answers by default: the first key is held, the rest not.
const answerFor = (pubkeys: string[]) => ({
  asOf: "2026-12-26T06:00:00.000Z",
  accounts: Object.fromEntries(
    pubkeys.map((pubkey, i) => [pubkey, i === 0 ? known : { known: false }]),
  ),
})

let server: Server
let url: string

beforeAll(async () => {
  const app = express()
  app.post("/nostr/accounts", ...nostrAccountsRoute)
  server = app.listen(0, "127.0.0.1")
  await new Promise((resolve) => server.once("listening", resolve))
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/nostr/accounts`
})

afterAll(
  () =>
    new Promise((resolve) => {
      server.close(resolve)
      server.closeAllConnections()
    }),
)

beforeEach(() => {
  jest.clearAllMocks()
  mockLookup.mockImplementation(async (pubkeys: string[]) => answerFor(pubkeys))
})

// The whole of an answer: its status, whether it says it is JSON, and its body
// (parsed when it is JSON, as text when it is not).
const post = async (
  body: string | Uint8Array<ArrayBuffer> | undefined,
  headers: Record<string, string> = { "content-type": "application/json" },
) => {
  const res = await fetch(url, { method: "POST", headers, body })
  const text = await res.text()
  const isJson = /^application\/json/.test(res.headers.get("content-type") ?? "")
  return { status: res.status, isJson, body: isJson ? JSON.parse(text) : text }
}

const REFUSED = { status: 400, isJson: true, body: { error: "invalid request" } }
const FORBIDDEN = { status: 403, isJson: true, body: { error: "forbidden" } }
const UNAVAILABLE = { status: 503, isJson: true, body: { error: "unavailable" } }

const ask = (pubkeys: unknown, headers?: Record<string, string>) =>
  post(JSON.stringify({ pubkeys }), headers && { ...headers })

const everythingLogged = () =>
  JSON.stringify([mockInfo.mock.calls, mockWarn.mock.calls, mockError.mock.calls])

describe("POST /nostr/accounts", () => {
  describe("an answer", () => {
    it("is what the use case returns, as JSON", async () => {
      expect(await ask([ALICE, BOB])).toStrictEqual({
        status: 200,
        isJson: true,
        body: {
          asOf: "2026-12-26T06:00:00.000Z",
          accounts: { [ALICE]: known, [BOB]: { known: false } },
        },
      })
      expect(mockLookup).toHaveBeenCalledWith([ALICE, BOB])
    })

    it("holds every key asked, and a key given more than once only once", async () => {
      const res = await ask([ALICE, BOB, ALICE, ALICE, BOB])

      expect(res.status).toBe(200)
      expect(mockLookup).toHaveBeenCalledTimes(1)
      expect(mockLookup).toHaveBeenCalledWith([ALICE, BOB])
      expect(Object.keys(res.body.accounts)).toStrictEqual([ALICE, BOB])
    })

    it("takes the largest request the contract allows, 100 keys", async () => {
      const pubkeys = Array.from({ length: 100 }, (_, i) =>
        i.toString(16).padStart(64, "0"),
      )

      const res = await ask(pubkeys)

      expect(res.status).toBe(200)
      expect(Object.keys(res.body.accounts).sort()).toStrictEqual(pubkeys)
    })

    it("takes a plain body that says its encoding is identity", async () => {
      const headers = {
        "content-type": "application/json",
        "content-encoding": "identity",
      }

      expect((await ask([ALICE], headers)).status).toBe(200)
    })

    it("takes a body just under 16 KB", async () => {
      const body = JSON.stringify({ pubkeys: [ALICE], padding: "x".repeat(15 * 1024) })

      expect((await post(body)).status).toBe(200)
    })

    it("logs how many keys were asked and found and how long it took, never the keys", async () => {
      await ask([ALICE, BOB, ALICE])

      expect(mockInfo).toHaveBeenCalledTimes(1)
      expect(mockInfo.mock.calls[0][0]).toStrictEqual({
        asked: 2,
        found: 1,
        durationMs: expect.any(Number),
      })
      expect(everythingLogged()).not.toContain(ALICE)
      expect(everythingLogged()).not.toContain(BOB)
    })
  })

  describe("a request that is not as the contract says", () => {
    it("is refused with 400 when it has no body", async () => {
      expect(await post(undefined)).toStrictEqual(REFUSED)
      expect(await post(undefined, {})).toStrictEqual(REFUSED)
      expect(await post("")).toStrictEqual(REFUSED)
      expect(mockLookup).not.toHaveBeenCalled()
    })

    it.each([
      ["text", "hello"],
      ["JSON cut short", `{"pubkeys": ["${ALICE}"`],
      ["a JSON string", `"${ALICE}"`],
      ["a JSON number", "42"],
      ["JSON null", "null"],
    ])("is refused with 400 when its body is %s", async (_name, body) => {
      expect(await post(body)).toStrictEqual(REFUSED)
      expect(mockLookup).not.toHaveBeenCalled()
    })

    it("is refused with 400 when its body is JSON sent as another content type", async () => {
      const body = JSON.stringify({ pubkeys: [ALICE] })
      const form = { "content-type": "application/x-www-form-urlencoded" }

      expect(await post(body, { "content-type": "text/plain" })).toStrictEqual(REFUSED)
      expect(await post(body, form)).toStrictEqual(REFUSED)
      expect(mockLookup).not.toHaveBeenCalled()
    })

    it.each([
      ["a list instead of an object", [ALICE]],
      ["an object without pubkeys", {}],
      ["pubkeys under another name", { keys: [ALICE] }],
      ["pubkeys that is a string", { pubkeys: ALICE }],
      ["pubkeys that is an object", { pubkeys: { 0: ALICE } }],
      ["pubkeys that is a number", { pubkeys: 1 }],
      ["pubkeys that is null", { pubkeys: null }],
      ["an empty list", { pubkeys: [] }],
      ["101 entries", { pubkeys: Array(101).fill(ALICE) }],
      ["an entry that is a number", { pubkeys: [ALICE, 42] }],
      ["an entry that is null", { pubkeys: [null] }],
      ["an entry that is a list", { pubkeys: [[ALICE]] }],
      ["an entry that is an object", { pubkeys: [{ pubkey: ALICE }] }],
      ["an uppercase key", { pubkeys: [ALICE.toUpperCase()] }],
      ["a key of 63 characters", { pubkeys: [ALICE.slice(0, 63)] }],
      ["a key of 65 characters", { pubkeys: [`${ALICE}0`] }],
      ["a key with a character that is not hex", { pubkeys: [`${ALICE.slice(0, 63)}g`] }],
      ["a key with a 0x prefix", { pubkeys: [`0x${ALICE.slice(2)}`] }],
      ["a key followed by a line break", { pubkeys: [`${ALICE}\n`] }],
      ["an empty key", { pubkeys: [""] }],
      ["one bad key after a good one", { pubkeys: [ALICE, "nope"] }],
    ])("is refused with 400 when it carries %s", async (_name, body) => {
      expect(await post(JSON.stringify(body))).toStrictEqual(REFUSED)
      expect(mockLookup).not.toHaveBeenCalled()
    })

    it("is refused with 400, as JSON, when its body is over 16 KB", async () => {
      // Valid JSON and a valid list, so only the size is wrong.
      const body = JSON.stringify({ pubkeys: [ALICE], padding: "x".repeat(17 * 1024) })

      expect(await post(body)).toStrictEqual(REFUSED)
      expect(mockLookup).not.toHaveBeenCalled()
    })

    it.each([
      ["gzip", gzipSync],
      ["deflate", deflateSync],
      ["br", brotliCompressSync],
    ])("is refused with 400 when its body is compressed: %s", async (encoding, pack) => {
      // The same request is answered when it is sent plain.
      const body = JSON.stringify({ pubkeys: [ALICE] })
      const headers = { "content-type": "application/json", "content-encoding": encoding }

      expect(await post(new Uint8Array(pack(body)), headers)).toStrictEqual(REFUSED)
      expect(mockLookup).not.toHaveBeenCalled()
      expect(mockWarn.mock.calls[0][0]).toStrictEqual({ reason: "encoding.unsupported" })
    })

    it("answers a body it cannot read with the same JSON, and logs none of it", async () => {
      // The whole answer is the one JSON object: no error page, no stack.
      expect(await post(`{"pubkeys": ["${ALICE}", oops]}`)).toStrictEqual(REFUSED)
      expect(mockLookup).not.toHaveBeenCalled()

      expect(mockWarn).toHaveBeenCalledTimes(1)
      expect(mockWarn.mock.calls[0][0]).toStrictEqual({ reason: "entity.parse.failed" })
      expect(everythingLogged()).not.toContain(ALICE)
      expect(everythingLogged()).not.toContain("oops")
    })

    it("is logged with the reason, not with what was sent", async () => {
      await ask([ALICE.toUpperCase()])

      expect(mockWarn).toHaveBeenCalledTimes(1)
      expect(everythingLogged().toLowerCase()).not.toContain(ALICE)
    })
  })

  describe("a request that came through a proxy", () => {
    it.each([
      ["X-Forwarded-For", "203.0.113.7"],
      ["X-Real-Ip", "203.0.113.7"],
      ["Forwarded", "for=203.0.113.7;proto=https"],
      ["x-forwarded-for", "203.0.113.7, 10.0.0.1"],
      ["X-REAL-IP", "203.0.113.7"],
    ])("is refused with 403 when it carries %s", async (header, value) => {
      const headers = { "content-type": "application/json", [header]: value }

      expect(await ask([ALICE], headers)).toStrictEqual(FORBIDDEN)
      expect(mockLookup).not.toHaveBeenCalled()
    })

    it("is refused before its body is read", async () => {
      const res = await post("x".repeat(64 * 1024), {
        "content-type": "application/json",
        "x-forwarded-for": "203.0.113.7",
      })

      expect(res).toStrictEqual(FORBIDDEN)
    })

    it("is logged with the name of the header, not its value", async () => {
      await ask([ALICE], {
        "content-type": "application/json",
        "x-forwarded-for": "203.0.113.7",
      })

      expect(mockWarn).toHaveBeenCalledTimes(1)
      expect(mockWarn.mock.calls[0][0]).toStrictEqual({ forwarded: ["x-forwarded-for"] })
      expect(everythingLogged()).not.toContain("203.0.113.7")
    })
  })

  describe("a fault", () => {
    it("answers 503 when the use case returns an error", async () => {
      mockLookup.mockResolvedValue(new UnknownRepositoryError("down"))

      expect(await ask([ALICE])).toStrictEqual(UNAVAILABLE)
    })

    it("answers 503 when the use case rejects", async () => {
      mockLookup.mockRejectedValue(new Error("boom"))

      expect(await ask([ALICE])).toStrictEqual(UNAVAILABLE)
    })

    it("answers 503 when the use case throws", async () => {
      mockLookup.mockImplementation(() => {
        throw new Error("boom")
      })

      expect(await ask([ALICE])).toStrictEqual(UNAVAILABLE)
    })

    it("answers 503 when the answer cannot be written as JSON", async () => {
      mockLookup.mockResolvedValue({ asOf: 1n, accounts: {} })

      expect(await ask([ALICE])).toStrictEqual(UNAVAILABLE)
    })

    it("logs the error, not the keys", async () => {
      const fault = new UnknownRepositoryError("down")
      mockLookup.mockResolvedValue(fault)

      await ask([ALICE, BOB])

      expect(mockError).toHaveBeenCalledTimes(1)
      expect(mockError.mock.calls[0][0]).toStrictEqual({ err: fault })
      expect(everythingLogged()).not.toContain(ALICE)
      expect(mockInfo).not.toHaveBeenCalled()
    })

    it("keeps answering afterwards", async () => {
      mockLookup.mockRejectedValueOnce(new Error("boom"))

      expect((await ask([ALICE])).status).toBe(503)
      expect((await ask([ALICE])).status).toBe(200)
    })
  })
})

// Express does not wait for the promise a handler returns. So the handler is
// called directly here, and its promise must resolve whatever goes wrong.
describe("nostrAccountsHandler", () => {
  const request = { body: { pubkeys: [ALICE] } } as unknown as Request

  const response = () => {
    const res = { headersSent: false, status: jest.fn(), json: jest.fn() }
    res.status.mockReturnValue(res)
    return res
  }

  const handle = (req: Request, res: unknown) =>
    nostrAccountsHandler(req, res as unknown as Response)

  beforeEach(() => {
    jest.clearAllMocks()
    mockLookup.mockImplementation(async (pubkeys: string[]) => answerFor(pubkeys))
  })

  it("resolves with 503 when the use case returns an error", async () => {
    mockLookup.mockResolvedValue(new UnknownRepositoryError("down"))
    const res = response()

    await expect(handle(request, res)).resolves.toBeUndefined()

    expect(res.status).toHaveBeenCalledWith(503)
    expect(res.json).toHaveBeenCalledWith({ error: "unavailable" })
  })

  it("resolves with 503 when the use case rejects", async () => {
    mockLookup.mockRejectedValue(new Error("boom"))
    const res = response()

    await expect(handle(request, res)).resolves.toBeUndefined()

    expect(res.status).toHaveBeenCalledWith(503)
    expect(res.json).toHaveBeenCalledWith({ error: "unavailable" })
  })

  it("resolves with 503 when the use case throws", async () => {
    mockLookup.mockImplementation(() => {
      throw new Error("boom")
    })
    const res = response()

    await expect(handle(request, res)).resolves.toBeUndefined()

    expect(res.status).toHaveBeenCalledWith(503)
  })

  it("resolves with 400 for a request with no parsed body at all", async () => {
    const res = response()

    await expect(handle({} as unknown as Request, res)).resolves.toBeUndefined()

    expect(res.status).toHaveBeenCalledWith(400)
    expect(mockLookup).not.toHaveBeenCalled()
  })

  it("resolves when the answer cannot be sent", async () => {
    const res = response()
    res.json.mockImplementation(() => {
      throw new Error("write after end")
    })

    await expect(handle(request, res)).resolves.toBeUndefined()
  })

  it("resolves when the 503 cannot be sent either", async () => {
    mockLookup.mockRejectedValue(new Error("boom"))
    const res = response()
    res.status.mockImplementation(() => {
      throw new Error("write after end")
    })

    await expect(handle(request, res)).resolves.toBeUndefined()
  })

  it("resolves when the log line fails after the answer went out", async () => {
    mockInfo.mockImplementation(() => {
      throw new Error("log stream closed")
    })
    const res = response()
    res.json.mockImplementation(() => {
      res.headersSent = true
    })

    await expect(handle(request, res)).resolves.toBeUndefined()

    expect(res.json).toHaveBeenCalledTimes(1)
    expect(res.status).not.toHaveBeenCalled()
  })

  it("resolves with 503 when logging the fault fails too", async () => {
    mockLookup.mockRejectedValue(new Error("boom"))
    mockError.mockImplementation(() => {
      throw new Error("log stream closed")
    })
    const res = response()

    await expect(handle(request, res)).resolves.toBeUndefined()

    expect(res.status).toHaveBeenCalledWith(503)
  })
})
