import mongoose from "mongoose"

import { LIVE_OPEN_STATUSES, type LiveSendStore } from "@app/usdt-send/live-send"
import type {
  Quote,
  Send,
  SendPatch,
  UsdtSendStatus,
  UsdtSendStore,
} from "@app/usdt-send/send"

import { SIM_BALANCE_MICRO } from "./simulated-provider"

const quoteSchema = new mongoose.Schema<Quote & { _id: string }>(
  {
    _id: String,
    accountId: { type: String, required: true },
    walletId: { type: String, required: true },
    simulated: { type: Boolean, required: true },
    address: { type: String, required: true },
    amountMicro: { type: String, required: true },
    feeMicro: { type: String, required: true },
    totalMicro: { type: String, required: true },
    createdAt: { type: Date, required: true },
    expiresAt: { type: Date, required: true },
    live: mongoose.Schema.Types.Mixed,
  },
  { versionKey: false },
)
quoteSchema.index({ accountId: 1, _id: 1 })
// One IBEX send-info per live quote.
quoteSchema.index(
  { "live.sendInfoId": 1 },
  { unique: true, partialFilterExpression: { "live.sendInfoId": { $type: "string" } } },
)
// Unused quotes are disposable a day after expiry; a used quote's terms are
// copied onto its send.
quoteSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 24 * 60 * 60 })

type StoredSend = Send & { _id: string; simulationSequence?: number }
const sendSchema = new mongoose.Schema<StoredSend>(
  {
    _id: String,
    accountId: { type: String, required: true },
    walletId: { type: String, required: true },
    simulated: { type: Boolean, required: true },
    quoteId: { type: String, required: true },
    idempotencyKey: { type: String, required: true },
    address: { type: String, required: true },
    amountMicro: { type: String, required: true },
    feeMicro: { type: String, required: true },
    totalMicro: { type: String, required: true },
    status: { type: String, required: true },
    simulationSequence: Number,
    providerTransactionId: String,
    txHash: String,
    failureReason: String,
    checkedAt: Date,
    createdAt: { type: Date, required: true },
    updatedAt: { type: Date, required: true },
    live: mongoose.Schema.Types.Mixed,
  },
  { versionKey: false },
)
// Live TEST pilot: one send per send-info, per owner approval, per collect
// invoice and per refund invoice; and at most one open send per matching
// transfer (live.openLock is set at insert and nulled only by a confirmed
// terminal transition, which drops it from this partial index).
export const LIVE_UNIQUE_PATHS = [
  "live.sendInfoId",
  "live.approvalDigest",
  "live.collect.hash",
  "live.refund.hash",
  "live.openLock",
] as const
for (const path of LIVE_UNIQUE_PATHS)
  sendSchema.index(
    { [path]: 1 },
    { unique: true, partialFilterExpression: { [path]: { $type: "string" } } },
  )
// The two guarantees against a second transfer for one approval.
sendSchema.index({ accountId: 1, idempotencyKey: 1 }, { unique: true })
sendSchema.index({ quoteId: 1 }, { unique: true })
sendSchema.index({ accountId: 1, simulated: 1, createdAt: -1 })
// Worker: open live sends, least recently checked first.
sendSchema.index({ simulated: 1, status: 1, checkedAt: 1 })
// Production pilot: whether a destination already received a live send.
sendSchema.index({ address: 1, simulated: 1 })
// One writer can reserve each next simulated debit. Legacy sends lack a
// sequence but still count in simulatedDebitedMicro.
sendSchema.index(
  { accountId: 1, simulationSequence: 1 },
  {
    unique: true,
    partialFilterExpression: { simulationSequence: { $type: "number" } },
  },
)
sendSchema.index(
  { providerTransactionId: 1 },
  {
    unique: true,
    partialFilterExpression: { providerTransactionId: { $type: "string" } },
  },
)

// Pilot-wide daily total, reserved before collection. usedMicro stays well
// inside Number's exact range under the pilot ceilings.
const dailySchema = new mongoose.Schema<{ _id: string; usedMicro: number }>(
  { _id: String, usedMicro: { type: Number, required: true } },
  { versionKey: false },
)

export const UsdtSendQuoteRecord = mongoose.model("UsdtSendQuote", quoteSchema)
export const UsdtSendRecord = mongoose.model("UsdtSend", sendSchema)
export const UsdtSendLiveDailyRecord = mongoose.model("UsdtSendLiveDaily", dailySchema)

const duplicate = (
  err: unknown,
): err is { code: 11000; keyPattern?: Record<string, number> } =>
  (err as { code?: number })?.code === 11000

let ready: Promise<unknown> | undefined
function ensureIndexes() {
  // Production may disable autoIndex. Never accept a send without the unique indexes.
  return (ready ??= Promise.all([
    UsdtSendQuoteRecord.createIndexes(),
    UsdtSendRecord.createIndexes(),
    UsdtSendLiveDailyRecord.createIndexes(),
  ]).catch((error) => {
    ready = undefined
    throw error
  }))
}

type WithId<T> = T & { _id: string }
const toQuote = ({ _id, ...q }: WithId<Quote>): Quote => ({ ...q, id: _id })
const toSend = (doc: WithId<Send>): Send => {
  const { _id, ...rest } = doc
  const s: Send = { ...rest, id: _id }
  for (const k of [
    "providerTransactionId",
    "txHash",
    "failureReason",
    "checkedAt",
  ] as const)
    if (s[k] === null || s[k] === undefined) delete s[k]
  return s
}

export const mongoUsdtSendStore = (
  now: () => Date = () => new Date(),
): UsdtSendStore => ({
  async insertQuote(q) {
    await ensureIndexes()
    const { id, ...rest } = q
    await UsdtSendQuoteRecord.create({ _id: id, ...rest })
  },
  async getQuote(accountId, id) {
    const doc = await UsdtSendQuoteRecord.findOne({ _id: id, accountId }).lean()
    return doc ? toQuote(doc as WithId<Quote>) : null
  },
  async insertSend(s) {
    await ensureIndexes()
    const { id, ...rest } = s
    for (let attempt = 0; attempt < 5; attempt++) {
      let simulationSequence: number | undefined
      if (s.simulated) {
        // Read the head first. An insert that races our balance check must
        // claim the same next sequence, and the losing writer rechecks funds.
        // A transition to FAILED only frees funds and needs no sequence.
        const head = await UsdtSendRecord.findOne({
          accountId: s.accountId,
          simulationSequence: { $type: "number" },
        })
          .sort({ simulationSequence: -1 })
          .select("simulationSequence")
          .lean()
        simulationSequence = (head?.simulationSequence ?? 0) + 1
        const debited = await simulatedDebitedMicro(s.accountId)
        if (debited + BigInt(s.totalMicro) > SIM_BALANCE_MICRO)
          return "insufficient_balance"
      }
      try {
        await new UsdtSendRecord({ _id: id, ...rest, simulationSequence }).save({
          w: "majority",
          j: true,
        })
        return "inserted"
      } catch (err) {
        if (!duplicate(err)) throw err
        if (!err.keyPattern?.simulationSequence) return "duplicate"
      }
    }
    throw new Error("Simulated USDT reservation is busy")
  },
  async findSendByKey(accountId, key) {
    const doc = await UsdtSendRecord.findOne({ accountId, idempotencyKey: key }).lean()
    return doc ? toSend(doc as WithId<Send>) : null
  },
  async findSendByQuote(quoteId) {
    const doc = await UsdtSendRecord.findOne({ quoteId }).lean()
    return doc ? toSend(doc as WithId<Send>) : null
  },
  async getSend(accountId, id) {
    const doc = await UsdtSendRecord.findOne({ _id: id, accountId }).lean()
    return doc ? toSend(doc as WithId<Send>) : null
  },
  async transition(id, from: UsdtSendStatus[], patch: SendPatch) {
    const doc = await UsdtSendRecord.findOneAndUpdate(
      {
        _id: id,
        status: { $in: from },
        ...(patch.providerTransactionId
          ? { providerTransactionId: { $in: [null, patch.providerTransactionId] } }
          : {}),
      },
      { $set: { ...patch, updatedAt: now() } },
      { new: true },
    ).lean()
    return doc ? toSend(doc as WithId<Send>) : null
  },
  async touch(id, at) {
    await UsdtSendRecord.updateOne({ _id: id }, { $max: { checkedAt: at } })
  },
  async listSends(accountId, simulated, limit) {
    const docs = await UsdtSendRecord.find({ accountId, simulated })
      .sort({ createdAt: -1 })
      .limit(limit)
      .lean()
    return docs.map((d) => toSend(d as WithId<Send>))
  },
})

const MAJORITY = { w: "majority" as const, j: true }
// The Mongo driver reads the nested write concern passed through by document.save.
const LIVE_SEND_SAVE_OPTIONS = { validateBeforeSave: true, writeConcern: MAJORITY }

/**
 * Store of the live TEST pilot (live-send.ts). Same collections as the
 * simulated store; live records carry `live` and simulated: false. Every
 * write is majority-journaled, and every state change is a compare-and-set.
 */
export const mongoLiveUsdtSendStore = (
  now: () => Date = () => new Date(),
): LiveSendStore => {
  const base = mongoUsdtSendStore(now)
  return {
    insertQuote: base.insertQuote,
    getQuote: base.getQuote,
    findSendByKey: base.findSendByKey,
    findSendByQuote: base.findSendByQuote,
    getSend: base.getSend,
    touch: base.touch,
    listSends: base.listSends,
    async insertSend(s) {
      await ensureIndexes()
      const { id, ...rest } = s
      try {
        await new UsdtSendRecord({ _id: id, ...rest }).save(LIVE_SEND_SAVE_OPTIONS)
        return "inserted"
      } catch (err) {
        if (!duplicate(err)) throw err
        return err.keyPattern?.["live.openLock"] ? "open_transfer" : "duplicate"
      }
    },
    async findOpenTransfer(lock) {
      const doc = await UsdtSendRecord.findOne({ "live.openLock": { $eq: lock } }).lean()
      return doc ? toSend(doc as WithId<Send>) : null
    },
    // Production pilot: a fresh destination has no live send of any status.
    async hasSendToAddress(address) {
      await ensureIndexes()
      const doc = await UsdtSendRecord.findOne({
        simulated: false,
        address: { $eq: address.toLowerCase() },
      })
        .select("_id")
        .lean()
      return !!doc
    },
    async findSendBySendInfo(sendInfoId) {
      const doc = await UsdtSendRecord.findOne({
        "live.sendInfoId": { $eq: sendInfoId },
      }).lean()
      return doc ? toSend(doc as WithId<Send>) : null
    },
    async update(id, guard, set, evidence) {
      const filter: Record<string, unknown> = { _id: id, status: { $in: guard.from } }
      for (const path of guard.absent ?? []) filter[path] = null
      for (const [path, value] of Object.entries(guard.equals ?? {}))
        filter[path] = { $eq: value }
      try {
        const doc = await UsdtSendRecord.findOneAndUpdate(
          filter,
          {
            $set: { ...set, updatedAt: now() },
            ...(evidence?.length
              ? { $push: { "live.evidence": { $each: evidence } } }
              : {}),
          },
          { new: true, writeConcern: MAJORITY },
        ).lean()
        return doc ? toSend(doc as WithId<Send>) : null
      } catch (err) {
        // A unique index refused the change (e.g. a provider id already
        // recorded on another send): the guard did not hold.
        if (duplicate(err)) return null
        throw err
      }
    },
    async claimDue({ now: at, lease, leaseMs, dueBefore, limit }) {
      await ensureIndexes()
      const out: Send[] = []
      for (let i = 0; i < limit; i++) {
        const doc = await UsdtSendRecord.findOneAndUpdate(
          {
            simulated: false,
            live: { $type: "object" },
            status: { $in: [...LIVE_OPEN_STATUSES] },
            $and: [
              { $or: [{ checkedAt: null }, { checkedAt: { $lte: dueBefore } }] },
              { $or: [{ "live.lease": null }, { "live.lease.until": { $lt: at } }] },
            ],
          },
          {
            $set: {
              "live.lease": { id: lease, until: new Date(at.getTime() + leaseMs) },
            },
          },
          { sort: { checkedAt: 1, createdAt: 1 }, new: true, writeConcern: MAJORITY },
        ).lean()
        if (!doc) break
        out.push(toSend(doc as WithId<Send>))
      }
      return out
    },
    async release(id, lease) {
      await UsdtSendRecord.updateOne(
        { "_id": { $eq: id }, "live.lease.id": { $eq: lease } },
        { $set: { "live.lease": null } },
      )
    },
    async reserveDaily(day, micro, capMicro) {
      const amount = Number(micro)
      const room = Number(capMicro - micro)
      if (room < 0) return false
      try {
        const doc = await UsdtSendLiveDailyRecord.findOneAndUpdate(
          { _id: day, usedMicro: { $lte: room } },
          { $inc: { usedMicro: amount } },
          { upsert: true, new: true, writeConcern: MAJORITY },
        ).lean()
        return !!doc
      } catch (err) {
        // The day exists but has no room: the upsert collides on _id.
        if (duplicate(err)) return false
        throw err
      }
    },
  }
}

/** Total debited by an account's simulated sends that did not fail. */
export async function simulatedDebitedMicro(accountId: string): Promise<bigint> {
  const docs = await UsdtSendRecord.find(
    { accountId, simulated: true, status: { $ne: "FAILED" } },
    { totalMicro: 1 },
  ).lean()
  return docs.reduce((sum, d) => sum + BigInt(d.totalMicro), 0n)
}
