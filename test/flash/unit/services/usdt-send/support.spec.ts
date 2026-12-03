import { generateKeyPairSync, sign } from "crypto"

import {
  authenticateSupportDelivery,
  productionUsdtSupport,
  supportStore,
} from "@services/usdt-send/support"
import { checkHubSignature } from "@services/ibex/webhook-server/middleware/verify-hub-signature"
import { roleMayAccess } from "@servers/authorization/admin-permissions"

describe("support settlement evidence", () => {
  const pair = generateKeyPairSync("ed25519")
  const dispatched = new Date(Date.now() - 2 * 86400_000)
  const timestamp = String(Math.floor(dispatched.getTime() / 1000) + 60)
  const webhookId = "ibex-fixture"
  const body = JSON.stringify({
    event: "Transactions",
    transaction: { id: "provider-1", transactionTypeId: 10 },
    sendInfo: { id: "quote-info" },
    crypto: { networkTransactionId: "0x" + "10".repeat(32) },
  })
  const signed = (time: string, bytes = body) => ({
    webhookId,
    timestamp: time,
    body: bytes,
    signature:
      "v1a," +
      sign(
        null,
        Buffer.from(webhookId + "." + time + "." + bytes),
        pair.privateKey,
      ).toString("base64"),
  })

  it("accepts an authentic historical send for inspection while HTTP ingress rejects the stale delivery", () => {
    const a = signed(timestamp)
    expect(authenticateSupportDelivery(a, dispatched, pair.publicKey)).toMatchObject({
      sendInfoId: "quote-info",
      transactionId: "provider-1",
    })
    expect(
      checkHubSignature({
        ...a,
        signatureHeader: a.signature,
        rawBody: Buffer.from(a.body),
        publicKey: pair.publicKey,
      }),
    ).toEqual({ ok: false, reason: "stale_timestamp" })
  })
  it("refuses a changed body, another issuer, and a different delivery id", () => {
    const a = signed(timestamp)
    expect(
      authenticateSupportDelivery({ ...a, body: body + " " }, dispatched, pair.publicKey),
    ).toBeUndefined()
    expect(
      authenticateSupportDelivery(
        a,
        dispatched,
        generateKeyPairSync("ed25519").publicKey,
      ),
    ).toBeUndefined()
    expect(
      authenticateSupportDelivery(
        { ...a, webhookId: "replacement" },
        dispatched,
        pair.publicKey,
      ),
    ).toBeUndefined()
  })
  it("refuses authentic deliveries preceding dispatch, in the future or on another rail", () => {
    for (const time of [Number(timestamp) - 1000, Math.ceil(Date.now() / 1000) + 1000]) {
      expect(
        authenticateSupportDelivery(signed(String(time)), dispatched, pair.publicKey),
      ).toBeUndefined()
    }
    expect(
      authenticateSupportDelivery(
        signed(
          timestamp,
          body.replace('"transactionTypeId":10', '"transactionTypeId":9'),
        ),
        dispatched,
        pair.publicKey,
      ),
    ).toBeUndefined()
  })
  it("uses the financial administrators' existing permissions for both actions", () => {
    for (const [kind, field] of [
      ["Query", "usdtSupportChecking"],
      ["Mutation", "usdtSupportResolve"],
    ] as const) {
      expect(roleMayAccess({ kind, field, roles: ["Accounts Manager"] })).toBe(true)
      expect(roleMayAccess({ kind, field, roles: ["Flash Admin"] })).toBe(false)
      expect(roleMayAccess({ kind, field, roles: [] })).toBe(false)
    }
  })
})

describe("production staff desk", () => {
  const PROD_ENV = {
    USDT_SEND_MODE: "production",
    USDT_SEND_PRODUCTION_ENVIRONMENT: "production",
  }
  const fakeModel = () => {
    const queries: Record<string, unknown>[] = []
    const model = {
      find: (q: Record<string, unknown>) => {
        queries.push(q)
        return { sort: () => ({ limit: () => ({ lean: async () => [] }) }) }
      },
      findOne: (q: Record<string, unknown>) => {
        queries.push(q)
        return { lean: async () => null }
      },
    }
    return { model: model as never, queries }
  }

  it("opens only on a production deployment with a production IBEX environment", () => {
    const { model } = fakeModel()
    const store = supportStore(model, "production")
    expect(productionUsdtSupport(PROD_ENV, "production", store)).toMatchObject({
      list: expect.any(Function),
      resolve: expect.any(Function),
    })
    for (const [env, ibex] of [
      [PROD_ENV, "sandbox"],
      [{ ...PROD_ENV, USDT_SEND_MODE: "test-pilot" }, "production"],
      [{ USDT_SEND_MODE: "production" }, "production"],
    ] as const)
      expect(() => productionUsdtSupport(env, ibex, store)).toThrow(
        "Production USDT support is available on Flash production only.",
      )
  })

  it("inspects real production rows only; the TEST desk never sees them", async () => {
    const { model, queries } = fakeModel()
    await supportStore(model, "production").list()
    await supportStore(model, "production").get("00000000-0000-4000-8000-000000000000")
    await supportStore(model).list()
    expect(queries[0]).toMatchObject({
      "simulated": false,
      "status": "UNCERTAIN",
      "live.environment": { $eq: "production" },
    })
    expect(queries[1]).toMatchObject({ "live.environment": { $eq: "production" } })
    expect(queries[2]).toMatchObject({ "live.environment": { $ne: "production" } })
  })
})
