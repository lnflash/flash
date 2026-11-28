import mongoose from "mongoose"

import type {
  ObservationDoc,
  ObservationStore,
} from "@app/pos-usdt-checkout/ethereum-detector"

// What the Ethereum detector last saw for one checkout. Apart from the
// checkout and credit collections: it is never part of the money path.
const transferSchema = new mongoose.Schema(
  {
    txHash: { type: String, required: true },
    logIndex: { type: Number, required: true },
    blockNumber: { type: Number, required: true },
    blockHash: { type: String, required: true },
    amount: { type: String, required: true },
  },
  { _id: false, versionKey: false },
)
const observationSchema = new mongoose.Schema<ObservationDoc>(
  {
    _id: String,
    version: { type: Number, required: true },
    address: { type: String, required: true },
    startedAt: { type: Number, required: true },
    nextBlock: Number,
    found: { type: transferSchema, default: undefined },
    checkedAt: { type: Number, required: true },
  },
  { versionKey: false },
)

const Observation = mongoose.model<ObservationDoc>(
  "PosUsdtChainObservation",
  observationSchema,
)
export { Observation as PosUsdtChainObservation }

const duplicate = (err: unknown) => (err as { code?: number })?.code === 11000

function plain(doc: ObservationDoc, version: number): ObservationDoc {
  const out: ObservationDoc = {
    _id: doc._id,
    version,
    address: doc.address,
    startedAt: doc.startedAt,
    checkedAt: doc.checkedAt,
  }
  if (typeof doc.nextBlock === "number") out.nextBlock = doc.nextBlock
  if (doc.found) {
    const { txHash, logIndex, blockNumber, blockHash, amount } = doc.found
    out.found = { txHash, logIndex, blockNumber, blockHash, amount }
  }
  return out
}

export const posUsdtObservationStore: ObservationStore = {
  async load(key) {
    const doc = await Observation.findById(key).lean().exec()
    return doc ? plain(doc as ObservationDoc, doc.version) : null
  },
  async save(doc) {
    const next = plain(doc, doc.version + 1)
    if (doc.version === 0) {
      try {
        await Observation.create(next)
        return true
      } catch (err) {
        if (duplicate(err)) return false
        throw err
      }
    }
    // A whole-document replace: a cleared `found` is really gone.
    const r = await Observation.replaceOne({ _id: doc._id, version: doc.version }, next)
    return r.modifiedCount === 1
  },
}
