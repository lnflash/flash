import { createServer, Server } from "http"
import { AddressInfo } from "net"

import { CallbackService } from "@services/svix"
import { UnknownSvixError } from "@services/svix/errors"

// The real Svix client against a local server, so the paths, the body and the
// error codes are the client's own.
const accountUuid = "5f0d9a1e-6c1b-4b0e-9a53-0d6f1f7f0c11" as AccountUuid

type Seen = { method?: string; url?: string; body: Record<string, unknown> }

describe("CallbackService.sendMessage", () => {
  let server: Server
  let seen: Seen[] = []
  let answer: { status: number; body: unknown }

  beforeAll(async () => {
    server = createServer((req, res) => {
      let raw = ""
      req.on("data", (chunk) => (raw += chunk))
      req.on("end", () => {
        seen.push({ method: req.method, url: req.url, body: JSON.parse(raw || "{}") })
        res.writeHead(answer.status, { "content-type": "application/json" })
        res.end(JSON.stringify(answer.body))
      })
    })
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  })

  afterAll(() => new Promise((resolve) => server.close(resolve)))

  beforeEach(() => {
    seen = []
  })

  const send = () =>
    CallbackService({
      secret: "testsk_local.eu",
      endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    }).sendMessage({
      accountUuid,
      eventType: "receive.lightning",
      payload: { txid: "tx-1", paymentHash: "hash" },
      eventId: "receive.lightning.hash",
    })

  it("posts one message, with its event id, and creates nothing", async () => {
    answer = {
      status: 202,
      body: {
        id: "msg_1",
        eventType: "receive.lightning",
        payload: {},
        timestamp: "2026-12-28T00:00:00Z",
      },
    }
    const result = await send()

    expect(result).toEqual(expect.objectContaining({ id: "msg_1" }))
    expect(seen).toEqual([
      {
        method: "POST",
        url: `/api/v1/app/account.${accountUuid}/msg`,
        body: expect.objectContaining({
          eventType: "receive.lightning",
          eventId: "receive.lightning.hash",
          payload: {
            txid: "tx-1",
            paymentHash: "hash",
            accountId: accountUuid,
            eventType: "receive.lightning",
          },
        }),
      },
    ])
  })

  it.each([
    ["no endpoint was ever registered", 404],
    ["the event was already sent", 409],
  ])("is a quiet no-op when %s", async (_name, status) => {
    answer = { status, body: { code: "x", detail: "x" } }
    await expect(send()).resolves.toBeUndefined()
    expect(seen).toHaveLength(1)
  })

  it("returns an error for a refused key", async () => {
    answer = { status: 401, body: { code: "authentication_failed", detail: "x" } }
    await expect(send()).resolves.toBeInstanceOf(UnknownSvixError)
  })
})
