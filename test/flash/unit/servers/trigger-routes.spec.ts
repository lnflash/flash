/**
 * The routes of the trigger server over real HTTP, with POST /nostr/accounts
 * switched off and on. Behind the route everything is real down to the model's
 * `find`, which is stubbed. The two older handlers are replaced: they are not
 * what is under test, only that they are still registered.
 */
import { randomUUID } from "crypto"
import fs from "fs"
import { Server } from "http"
import { AddressInfo } from "net"
import path from "path"

import { Request, Response } from "express"
import { Types } from "mongoose"

import { isNostrAccountsEndpointEnabled, yamlConfig } from "@config"
import { triggerRoutes } from "@servers/trigger-routes"
import { baseLogger } from "@services/logger"
import { Account } from "@services/mongoose/schema"

// Stands in for the health check, and records the options it is built with.
const mockHealthz = jest.fn()
jest.mock("@servers/middlewares/healthz", () => ({
  __esModule: true,
  default: (options: unknown) => mockHealthz(options),
}))
jest.mock("@servers/middlewares/edge-addresses", () => ({
  edgeAddressesHandler: (_req: Request, res: Response) =>
    res.json({ locked: [], customers: [] }),
}))
// The real accounts repository, without the other repositories that the barrel
// loads with it.
jest.mock("@services/mongoose", () => ({
  AccountsRepository: jest.requireActual("@services/mongoose/accounts")
    .AccountsRepository,
}))
jest.mock("@services/logger", () => {
  const logger: Record<string, unknown> = {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  }
  logger.child = () => logger
  return { baseLogger: logger }
})

// The two example keys of NIP-19. Only the first is held by an account.
const ALICE = "3bf0c63fcb93463407af97a5e5ee64fa883d107ef9e558472c4eb9aaaefa459d"
const ALICE_NPUB = "npub180cvv07tjdrrgpa0j7j7tmnyl2yr6yr7l8j4s3evf6u64th6gkwsyjh6w6"
const BOB = "7e7e9c42a91bfef19fa929e5fda1b72e0ebc1a4c1141673e2794234d86addf4e"

const alice = {
  _id: new Types.ObjectId(),
  id: randomUUID(),
  npub: ALICE_NPUB,
  level: 2,
  statusHistory: [{ status: "active", updatedAt: new Date("2026-03-01T12:00:00.000Z") }],
  created_at: new Date("2026-03-01T12:00:00.000Z"),
}

const servers: Server[] = []

// With no options the switch is read from the configuration, as the trigger
// process does.
const listen = async (...options: Parameters<typeof triggerRoutes>) => {
  const server = triggerRoutes(...options).listen(0, "127.0.0.1")
  servers.push(server)
  await new Promise((resolve) => server.once("listening", resolve))
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

const askAccounts = (base: string, headers: Record<string, string> = {}) =>
  fetch(`${base}/nostr/accounts`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ pubkeys: [ALICE, BOB, ALICE] }),
  })

// Parsed here and not by `Response.json`, so the objects compare as plain ones.
const bodyOf = async (res: globalThis.Response) => JSON.parse(await res.text())

let find: jest.SpyInstance

beforeEach(() => {
  jest.clearAllMocks()
  mockHealthz.mockImplementation(
    () => (_req: Request, res: Response) => res.status(200).send(),
  )
  find = jest.spyOn(Account, "find").mockImplementation(((filter: {
    npub: { $in: string[] }
  }) => ({
    lean: async () => [alice].filter(({ npub }) => filter.npub.$in.includes(npub)),
  })) as never)
})

afterEach(async () => {
  jest.restoreAllMocks()
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise((resolve) => {
          server.close(resolve)
          server.closeAllConnections()
        }),
    ),
  )
})

describe("the trigger server's routes", () => {
  describe("with POST /nostr/accounts switched off", () => {
    it("has no such route: the path answers 404 and nothing is read", async () => {
      const base = await listen({ nostrAccounts: false })

      const res = await askAccounts(base)

      expect(res.status).toBe(404)
      expect(find).not.toHaveBeenCalled()
    })

    it("answers 404 there for a forwarded request too, not 403", async () => {
      const base = await listen({ nostrAccounts: false })

      const res = await askAccounts(base, { "x-forwarded-for": "203.0.113.7" })

      expect(res.status).toBe(404)
    })

    it("still serves the health check and the edge addresses", async () => {
      const base = await listen({ nostrAccounts: false })

      expect((await fetch(`${base}/healthz`)).status).toBe(200)
      expect((await fetch(`${base}/edge/addresses`)).status).toBe(200)
    })
  })

  describe("with the switch left to the configuration", () => {
    // The configuration as loaded, with the switch set for one test.
    const withSwitch = async (enabled: boolean, run: () => Promise<void>) => {
      const shipped = yamlConfig.nostrAccountsEndpoint
      yamlConfig.nostrAccountsEndpoint = { enabled }
      try {
        await run()
      } finally {
        yamlConfig.nostrAccountsEndpoint = shipped
      }
    }

    it("has no such route with the configuration as it ships", async () => {
      expect(isNostrAccountsEndpointEnabled()).toBe(false)

      const base = await listen()

      expect((await askAccounts(base)).status).toBe(404)
      expect(find).not.toHaveBeenCalled()
    })

    it("has the route where the configuration switches it on", async () => {
      await withSwitch(true, async () => {
        const base = await listen()

        expect((await askAccounts(base)).status).toBe(200)
      })
    })

    it("has no such route where the configuration switches it off", async () => {
      await withSwitch(false, async () => {
        const base = await listen()

        expect((await askAccounts(base)).status).toBe(404)
      })
    })

    // trigger.ts runs only as the main module, so it cannot be loaded here.
    // Its source is read instead: it builds the routes with no options, which
    // leaves the switch to the configuration.
    it("is how the trigger process builds its routes", () => {
      const source = fs.readFileSync(
        path.join(__dirname, "..", "..", "..", "..", "src", "servers", "trigger.ts"),
        "utf8",
      )

      expect(source.match(/triggerRoutes\([^)]*\)/g)).toStrictEqual(["triggerRoutes()"])
    })
  })

  describe("a line in the log", () => {
    const REGISTERED = "POST /nostr/accounts is registered"

    it("says the route is registered when it is", async () => {
      await listen({ nostrAccounts: true })

      expect(baseLogger.info).toHaveBeenCalledWith(REGISTERED)
    })

    it("does not say so when it is not", async () => {
      await listen({ nostrAccounts: false })

      expect(baseLogger.info).not.toHaveBeenCalledWith(REGISTERED)
    })
  })

  it("builds the health check to look at the database and redis only", async () => {
    await listen({ nostrAccounts: false })

    expect(mockHealthz).toHaveBeenCalledTimes(1)
    expect(mockHealthz).toHaveBeenCalledWith({
      checkDbConnectionStatus: true,
      checkRedisStatus: true,
      checkLndsStatus: false,
      checkBriaStatus: false,
    })
  })

  describe("with POST /nostr/accounts switched on", () => {
    it("answers for every key asked, with one read", async () => {
      const base = await listen({ nostrAccounts: true })

      const res = await askAccounts(base)

      expect(res.status).toBe(200)
      const { asOf, accounts } = await bodyOf(res)
      expect(asOf).toBe(new Date(asOf).toISOString())
      expect(accounts).toStrictEqual({
        [ALICE]: {
          known: true,
          account: alice.id,
          status: "active",
          active: true,
          level: 2,
          createdAt: "2026-03-01T12:00:00.000Z",
          lockedAt: null,
        },
        [BOB]: { known: false },
      })
      expect(find).toHaveBeenCalledTimes(1)
    })

    it("answers 503 when the read fails, and never an empty list", async () => {
      find.mockImplementation((() => ({
        lean: async () => {
          throw new Error("connection 3 to 10.0.0.5:27017 closed")
        },
      })) as never)
      const base = await listen({ nostrAccounts: true })

      const res = await askAccounts(base)

      expect(res.status).toBe(503)
      expect(await bodyOf(res)).toStrictEqual({ error: "unavailable" })
    })

    it("refuses a forwarded request with 403", async () => {
      const base = await listen({ nostrAccounts: true })

      const res = await askAccounts(base, { forwarded: "for=203.0.113.7" })

      expect(res.status).toBe(403)
      expect(find).not.toHaveBeenCalled()
    })

    it("answers only to POST on that path", async () => {
      const base = await listen({ nostrAccounts: true })

      expect((await fetch(`${base}/nostr/accounts`)).status).toBe(404)
      expect((await fetch(`${base}/nostr`, { method: "POST" })).status).toBe(404)
    })

    it("still serves the health check and the edge addresses", async () => {
      const base = await listen({ nostrAccounts: true })

      expect((await fetch(`${base}/healthz`)).status).toBe(200)
      expect((await fetch(`${base}/edge/addresses`)).status).toBe(200)
    })
  })
})
