import type { ChainDetector, Row } from "./checkout"

/**
 * Early "payment detected" for a POS USDT checkout, read straight from
 * Ethereum mainnet. A hint for the register and the Live Activity only: it can
 * move a sale from AWAITING_PAYMENT to DETECTED, never to PAID. PAID comes
 * from IBEX's verified accounting alone, and nothing here writes a checkout
 * row or a credit.
 *
 * A transfer counts only when all of these hold:
 *   - the endpoint answers chain id 1 with the mainnet genesis block;
 *   - an eth_getLogs entry of the USDT contract's Transfer event, to the
 *     sale's published address, for a positive amount, not `removed`;
 *   - its block is the canonical block at that height (eth_getBlockByNumber)
 *     and is timestamped no earlier than the sale started;
 *   - its transaction receipt succeeded, sits in that same block and holds
 *     the very same log.
 *
 * What was found is persisted (ObservationStore), with a scan cursor, so a
 * restart, an outage or a sale's age never loses it. Every later look checks
 * it again: a transfer whose block was replaced is cleared and the cursor
 * rewound so a re-inclusion is found again. A failed look (timeout, outage,
 * budget, wrong network) changes nothing that was stored.
 *
 * Bounded: one look per sale per `minIntervalMs` (in process and across
 * processes), at most `maxInflight` looks at once and `rpcPerSecond` calls per
 * process, at most `callsPerPass` calls and `queriesPerPass` log queries of
 * `spanBlocks` blocks per look, and no scan ever starts for a sale older than
 * `maxWatchMs`. A status read never waits longer than `waitMs` for a look.
 */

export const MAINNET_CHAIN_ID = 1
export const MAINNET_GENESIS_HASH =
  "0xd4e56740f876aef8c010b86a40d5f56745a118d0906a34e69aec8c0db1cb8fa3"
export const USDT_CONTRACT = "0xdac17f958d2ee523a2206206994597c13d831ec7"
// keccak256("Transfer(address,address,uint256)")
export const TRANSFER_TOPIC =
  "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef"
// Post-merge slot time; missed slots only make blocks rarer.
const SLOT_MS = 12_000

export const DEFAULT_LIMITS = {
  minIntervalMs: 4_000,
  waitMs: 1_500,
  maxInflight: 4,
  rpcPerSecond: 20,
  callsPerPass: 16,
  spanBlocks: 500,
  queriesPerPass: 2,
  // Recent blocks scanned again on every look, so a replaced block is re-read.
  reorgWindow: 64,
  corroborationsPerPass: 3,
  maxWatchMs: 24 * 60 * 60 * 1000,
  networkTtlMs: 10 * 60 * 1000,
  cacheSize: 2_000,
}
export type DetectorLimits = typeof DEFAULT_LIMITS

// JSON-RPC: resolves to `result`, throws on any transport or RPC error.
export type Rpc = (method: string, params: unknown[]) => Promise<unknown>

export type ChainTransfer = {
  txHash: string
  logIndex: number
  blockNumber: number
  blockHash: string
  // Raw USDT units (6 decimals), decimal string.
  amount: string
}

export type ObservationDoc = {
  // The checkout key.
  _id: string
  // Optimistic concurrency; 0 for a doc not stored yet.
  version: number
  address: string
  // ms. Transfers in blocks timestamped before this are not the sale's.
  startedAt: number
  // Blocks below this were scanned (less the reorg window). Unset before the first scan.
  nextBlock?: number
  found?: ChainTransfer
  // ms of the last completed look, 0 for never.
  checkedAt: number
}

export type ObservationStore = {
  load(key: string): Promise<ObservationDoc | null>
  // Inserts when doc.version is 0 (false if one exists), else replaces only
  // while the stored version is still doc.version. Stores version + 1.
  save(doc: ObservationDoc): Promise<boolean>
}

export type DetectorDependencies = {
  rpc: Rpc
  store: ObservationStore
  now(): number
  // Never given the RPC URL, an RPC error message or a receipt id.
  report(event: string, detail: Record<string, unknown>): void
  limits?: Partial<DetectorLimits>
}

class Unavailable extends Error {}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v)
const quantity = (v: unknown): number => {
  if (typeof v !== "string" || !/^0x(0|[1-9a-f][0-9a-f]{0,12})$/i.test(v))
    throw new Unavailable("quantity")
  return Number.parseInt(v, 16)
}
const hash32 = (v: unknown): string | undefined =>
  typeof v === "string" && /^0x[0-9a-f]{64}$/i.test(v) ? v.toLowerCase() : undefined
const hex = (n: number) => "0x" + n.toString(16)
const toTopic = (address: string) => "0x" + "0".repeat(24) + address.slice(2)

/** A USDT Transfer to `address` for a positive amount, or undefined. */
function transferTo(address: string, log: unknown, txHash?: string) {
  if (!isRecord(log) || log.removed === true) return undefined
  if (typeof log.address !== "string" || log.address.toLowerCase() !== USDT_CONTRACT)
    return undefined
  const topics = log.topics
  if (!Array.isArray(topics) || topics.length !== 3) return undefined
  if (
    String(topics[0]).toLowerCase() !== TRANSFER_TOPIC ||
    String(topics[2]).toLowerCase() !== toTopic(address)
  )
    return undefined
  if (typeof log.data !== "string" || !/^0x[0-9a-f]{64}$/i.test(log.data))
    return undefined
  const amount = BigInt(log.data)
  if (amount <= 0n) return undefined
  const tx = hash32(log.transactionHash)
  const blockHash = hash32(log.blockHash)
  if (!tx || !blockHash || (txHash && tx !== txHash)) return undefined
  try {
    return {
      txHash: tx,
      logIndex: quantity(log.logIndex),
      blockNumber: quantity(log.blockNumber),
      blockHash,
      amount: amount.toString(),
    }
  } catch {
    return undefined
  }
}

export function ethereumUsdtDetector(d: DetectorDependencies): ChainDetector {
  const limits = { ...DEFAULT_LIMITS, ...d.limits }
  const recent = new Map<string, { at: number; found: boolean }>()
  const flights = new Map<string, Promise<boolean>>()
  let network: { at: number; ok: boolean } | undefined
  let tokens = limits.rpcPerSecond
  let refilledAt = d.now()

  function remember(key: string, found: boolean) {
    recent.delete(key)
    recent.set(key, { at: d.now(), found })
    if (recent.size > limits.cacheSize)
      recent.delete(recent.keys().next().value as string)
  }

  // One look's RPC: its own call budget, inside the process-wide rate.
  function budgeted(): Rpc {
    let left = limits.callsPerPass
    return (method, params) => {
      const t = d.now()
      tokens = Math.min(
        limits.rpcPerSecond,
        tokens + ((t - refilledAt) * limits.rpcPerSecond) / 1000,
      )
      refilledAt = t
      if (left <= 0 || tokens < 1) return Promise.reject(new Unavailable("budget"))
      left--
      tokens--
      return d.rpc(method, params)
    }
  }

  async function checkNetwork(call: Rpc) {
    const t = d.now()
    if (network && t - network.at < (network.ok ? limits.networkTtlMs : 60_000)) {
      if (!network.ok) throw new Unavailable("wrong_network")
      return
    }
    const id = await call("eth_chainId", [])
    const genesis = await call("eth_getBlockByNumber", ["0x0", false])
    let ok = false
    try {
      ok =
        quantity(id) === MAINNET_CHAIN_ID &&
        isRecord(genesis) &&
        hash32(genesis.hash) === MAINNET_GENESIS_HASH
    } catch {
      ok = false
    }
    network = { at: t, ok }
    if (!ok) {
      d.report("chain_wrong_network", {})
      throw new Unavailable("wrong_network")
    }
  }

  async function blockAt(call: Rpc, n: number, cache: Map<number, unknown>) {
    if (!cache.has(n)) cache.set(n, await call("eth_getBlockByNumber", [hex(n), false]))
    const block = cache.get(n)
    if (block === null) return undefined
    if (!isRecord(block)) throw new Unavailable("block")
    const hash = hash32(block.hash)
    if (!hash) throw new Unavailable("block")
    return { hash, timestamp: quantity(block.timestamp) }
  }

  // The transfer as the canonical chain holds it now; "gone" when provably not.
  async function confirm(
    call: Rpc,
    doc: ObservationDoc,
    txHash: string,
    blocks: Map<number, unknown>,
    expected?: ChainTransfer,
  ): Promise<ChainTransfer | "gone"> {
    const receipt = await call("eth_getTransactionReceipt", [txHash])
    if (receipt === null) return "gone"
    if (!isRecord(receipt)) throw new Unavailable("receipt")
    if (receipt.status !== "0x1" || hash32(receipt.transactionHash) !== txHash)
      return "gone"
    const blockHash = hash32(receipt.blockHash)
    const blockNumber = quantity(receipt.blockNumber)
    const logs = Array.isArray(receipt.logs) ? receipt.logs : []
    const held = logs
      .map((l) => transferTo(doc.address, l, txHash))
      .find(
        (t) =>
          t &&
          t.blockHash === blockHash &&
          t.blockNumber === blockNumber &&
          (!expected ||
            (t.logIndex === expected.logIndex && t.amount === expected.amount)),
      )
    if (!held) return "gone"
    const block = await blockAt(call, blockNumber, blocks)
    if (!block || block.hash !== blockHash) return "gone"
    if (block.timestamp * 1000 < doc.startedAt) return "gone"
    return held
  }

  async function scan(call: Rpc, doc: ObservationDoc, head: number) {
    const blocks = new Map<number, unknown>()
    const floor = head + 1 - limits.reorgWindow
    let from = doc.nextBlock as number
    let tries = 0
    for (let q = 0; q < limits.queriesPerPass && from <= head; q++) {
      const to = Math.min(head, from + limits.spanBlocks - 1)
      const logs = await call("eth_getLogs", [
        {
          fromBlock: hex(from),
          toBlock: hex(to),
          address: USDT_CONTRACT,
          topics: [TRANSFER_TOPIC, null, toTopic(doc.address)],
        },
      ])
      if (!Array.isArray(logs)) throw new Unavailable("logs")
      const candidates = logs
        .map((l) => transferTo(doc.address, l))
        .filter(
          (t): t is ChainTransfer => !!t && t.blockNumber >= from && t.blockNumber <= to,
        )
        .sort((a, b) => a.blockNumber - b.blockNumber || a.logIndex - b.logIndex)
      for (const c of candidates) {
        if (tries++ >= limits.corroborationsPerPass) {
          // Carry on from here next time.
          doc.nextBlock = Math.max(
            doc.nextBlock as number,
            Math.min(c.blockNumber, floor),
          )
          return undefined
        }
        // Only the exact log the index reported, in the block it named.
        const held = await confirm(call, doc, c.txHash, blocks, c)
        if (held !== "gone" && held.blockHash === c.blockHash) return held
      }
      doc.nextBlock = Math.max(doc.nextBlock as number, Math.min(to + 1, floor))
      from = to + 1
    }
    return undefined
  }

  async function pass(row: Row, prior: ObservationDoc | null): Promise<boolean> {
    const address = (row.address as string).toLowerCase()
    const t = d.now()
    let doc: ObservationDoc
    if (prior) {
      if (prior.address !== address) {
        d.report("chain_address_mismatch", { checkout: row._id.slice(0, 12) })
        return false
      }
      doc = { ...prior, found: prior.found && { ...prior.found } }
    } else {
      // A sale published before detection existed: anchored to its creation.
      const created = row.createdAt ? new Date(row.createdAt).getTime() : NaN
      if (!Number.isFinite(created)) return false
      doc = { _id: row._id, version: 0, address, startedAt: created, checkedAt: 0 }
    }
    // Never start an unbounded history scan for an old sale.
    if (
      !doc.found &&
      doc.nextBlock === undefined &&
      t - doc.startedAt > limits.maxWatchMs
    )
      return false

    const call = budgeted()
    await checkNetwork(call)
    const head = quantity(await call("eth_blockNumber", []))

    if (doc.found) {
      const was = doc.found
      const now = await confirm(call, doc, was.txHash, new Map())
      if (now === "gone") {
        d.report("chain_transfer_noncanonical", { checkout: row._id.slice(0, 12) })
        delete doc.found
        doc.nextBlock = Math.min(doc.nextBlock ?? was.blockNumber, was.blockNumber)
      } else doc.found = now
    }
    if (!doc.found) {
      if (doc.nextBlock === undefined) {
        const elapsed = Math.max(0, t - doc.startedAt)
        doc.nextBlock = Math.max(0, head - Math.ceil(elapsed / SLOT_MS) - 2)
      }
      doc.found = await scan(call, doc, head)
      if (doc.found)
        d.report("chain_transfer_detected", { checkout: row._id.slice(0, 12) })
    }
    if (!doc.found) delete doc.found
    doc.checkedAt = t
    // A lost race: another process looked at the same moment. Its answer stands.
    if (await d.store.save(doc)) return !!doc.found
    return !!(await d.store.load(row._id))?.found
  }

  function withDeadline(p: Promise<boolean>, fallback: boolean) {
    let timer: NodeJS.Timeout | undefined
    const late = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(fallback), limits.waitMs)
      timer.unref?.()
    })
    return Promise.race([p, late]).finally(() => clearTimeout(timer))
  }

  return {
    async watch(key, address) {
      try {
        await d.store.save({
          _id: key,
          version: 0,
          address: address.toLowerCase(),
          startedAt: d.now(),
          checkedAt: 0,
        })
      } catch {
        d.report("chain_watch_unstored", { checkout: key.slice(0, 12) })
      }
    },

    async detected(row) {
      if (!row.address) return false
      const key = row._id
      const hit = recent.get(key)
      if (hit && d.now() - hit.at < limits.minIntervalMs) return hit.found
      let prior: ObservationDoc | null
      try {
        prior = await d.store.load(key)
      } catch {
        return hit?.found ?? false
      }
      const stored = !!prior?.found
      if (prior && d.now() - prior.checkedAt < limits.minIntervalMs) {
        remember(key, stored)
        return stored
      }
      let flight = flights.get(key)
      if (!flight) {
        if (flights.size >= limits.maxInflight) return stored
        flight = pass(row, prior)
          .catch((err) => {
            d.report("chain_unavailable", {
              checkout: key.slice(0, 12),
              reason: err instanceof Unavailable ? err.message : "rpc",
            })
            // A failed look keeps what was stored.
            return stored
          })
          .then((found) => {
            remember(key, found)
            return found
          })
          .finally(() => flights.delete(key))
        flights.set(key, flight)
      }
      return withDeadline(flight, stored)
    },
  }
}
