import mongoose from "mongoose"

import { IbexConfig } from "@config"
import { ethereumRecipientVerifier } from "@app/usdt-send/chain-proof"
import {
  usdtSupport,
  type SupportStore,
  type ArchivedDelivery,
} from "@app/usdt-send/support"
import { readHubCryptoSendSignal } from "@domain/usdt-send/live"
import { hubPublicKey } from "@services/ibex/hub-public-key"
import { verifyHubPayload } from "@services/ibex/webhook-server/middleware/verify-hub-signature"
import { flashEthereumRpc } from "@services/pos-usdt-checkout/ethereum"

import { ibexLiveUsdtSendPort } from "./ibex-live-adapter"
import { UsdtSendRecord } from "./store"

export function supportStore(
  model = UsdtSendRecord,
  environment: "test" | "production" = "test",
): SupportStore {
  // Each desk sees only its own environment's rows.
  const live = {
    "simulated": false,
    "live": { $type: "object" },
    "live.environment":
      environment === "production" ? { $eq: "production" } : { $ne: "production" },
  }
  return {
    async list(before, receiptId) {
      const query = receiptId
        ? { _id: receiptId }
        : { status: "UNCERTAIN", ...(before ? { _id: { $gt: before } } : {}) }
      const rows = await model
        .find({ ...live, ...query })
        .sort({ _id: 1 })
        .limit(25)
        .lean()
      return rows.map(({ _id, ...s }) => ({ ...s, id: String(_id) }))
    },
    async get(id) {
      const row = await model.findOne({ ...live, _id: id }).lean()
      return row ? { ...row, id: String(row._id) } : null
    },
    async complete(s, set, audit) {
      // A newly recorded signal, refund, worker claim or changed approval invalidates this snapshot.
      // The existing unique providerTransactionId index also prevents two receipts claiming one payout.
      const guard = {
        _id: s.id,
        simulated: false,
        status: "UNCERTAIN",
        providerTransactionId: s.providerTransactionId ?? null,
        txHash: s.txHash ?? null,
        failureReason: s.failureReason ?? null,
        accountId: s.accountId,
        walletId: s.walletId,
        address: s.address,
        amountMicro: s.amountMicro,
        feeMicro: s.feeMicro,
        totalMicro: s.totalMicro,
        quoteId: s.quoteId,
        live: { $eq: s.live },
      }
      try {
        const result = await model.updateOne(
          guard,
          { $set: set, $push: { "live.evidence": { $each: audit } } },
          { writeConcern: { w: "majority", j: true } },
        )
        return result.modifiedCount === 1
      } catch (error) {
        if ((error as { code?: number }).code === 11000) return false
        throw error
      }
    },
  }
}

export function authenticateSupportDelivery(
  a: ArchivedDelivery,
  dispatched: Date,
  key = hubPublicKey,
) {
  // Archived evidence has its own lifetime: after this dispatch and up to now (with delivery clock skew).
  // The online webhook still enforces its five-minute freshness window.
  if (
    !key ||
    !a.body ||
    Buffer.byteLength(a.body) > 65536 ||
    !/^[A-Za-z0-9_-]{1,128}$/.test(a.webhookId) ||
    !/^\d{10}$/.test(a.timestamp) ||
    a.signature.length > 2048
  )
    return
  const signedAt = Number(a.timestamp) * 1000
  if (signedAt < dispatched.getTime() - 300000 || signedAt > Date.now() + 300000) return
  if (
    !verifyHubPayload({
      webhookId: a.webhookId,
      timestamp: a.timestamp,
      signatureHeader: a.signature,
      rawBody: Buffer.from(a.body),
      publicKey: key,
    })
  )
    return
  try {
    const event = readHubCryptoSendSignal(JSON.parse(a.body))
    if (event.kind === "signal") return { ...event, webhookId: a.webhookId }
  } catch {
    return
  }
}

const deskFor = (store: SupportStore) => {
  const rpc = flashEthereumRpc(process.env)
  const { transactionDetails, getCryptoSendTransaction } = ibexLiveUsdtSendPort()
  return usdtSupport({
    store,
    provider: { transactionDetails, getCryptoSendTransaction },
    chain: rpc
      ? ethereumRecipientVerifier(rpc)
      : async () => ({ ok: false as const, reason: "unavailable" }),
    authenticateArchive: authenticateSupportDelivery,
  })
}

export function testUsdtSupport(store = supportStore()) {
  if (
    process.env.USDT_SEND_LIVE_ENVIRONMENT !== "test" ||
    process.env.USDT_SEND_MODE !== "test-pilot" ||
    IbexConfig.environment !== "sandbox"
  )
    throw Error("USDT support is available on Flash TEST only.")
  return deskFor(store)
}

/**
 * Production staff desk: the real production rows only, through the same
 * protected admin fields (list and the fully verified resolve). Never the
 * rehearsal collection, never a TEST row. Works while killed: it is
 * reconciliation, not a new transfer.
 */
export function productionUsdtSupport(
  env: Record<string, string | undefined> = process.env,
  ibexEnvironment: unknown = IbexConfig.environment,
  store = supportStore(UsdtSendRecord, "production"),
) {
  if (
    (env.USDT_SEND_MODE ?? "").trim().toLowerCase() !== "production" ||
    env.USDT_SEND_PRODUCTION_ENVIRONMENT !== "production" ||
    ibexEnvironment !== "production"
  )
    throw Error("Production USDT support is available on Flash production only.")
  return deskFor(store)
}

// The public send store and worker never read the rehearsal collection.
let rehearsalModel: typeof UsdtSendRecord | undefined
export function supportForStaffDesk(replay = false) {
  // Never a TEST replay against a production IBEX environment.
  if (replay && IbexConfig.environment === "production")
    throw Error("Replay is available only on TEST.")
  if (!replay)
    return (process.env.USDT_SEND_MODE ?? "").trim().toLowerCase() === "production"
      ? productionUsdtSupport()
      : testUsdtSupport()
  if (
    process.env.USDT_SEND_LIVE_ENVIRONMENT !== "test" ||
    IbexConfig.environment !== "sandbox"
  )
    throw Error("Replay is available only on TEST.")
  rehearsalModel ??= mongoose.model(
    "UsdtStaffRehearsal",
    UsdtSendRecord.schema.clone(),
    "usdtstaffrehearsals",
  )
  return testUsdtSupport(supportStore(rehearsalModel))
}
