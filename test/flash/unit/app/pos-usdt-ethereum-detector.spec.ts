import { createHash } from "crypto"

import type { Row } from "@app/pos-usdt-checkout/checkout"
import {
  ethereumUsdtDetector,
  MAINNET_GENESIS_HASH,
  ObservationDoc,
  ObservationStore,
  Rpc,
  TRANSFER_TOPIC,
  USDT_CONTRACT,
} from "@app/pos-usdt-checkout/ethereum-detector"

const N0 = 20_000_000
// Timestamp (ms) of block N0; one block per 12 s slot.
const T0 = 1_700_000_000_000
const KEY = "c".repeat(64)
const ADDRESS = "0x" + "ab".repeat(20)
const PAYER = "0x" + "11".repeat(20)
const OTHER_TOKEN = "0x" + "22".repeat(20)
const h = (tag: string) => "0x" + createHash("sha256").update(tag).digest("hex")
const hex = (n: number) => "0x" + n.toString(16)
const word = (n: bigint) => "0x" + n.toString(16).padStart(64, "0")
const topicOf = (a: string) => "0x" + "0".repeat(24) + a.slice(2)
const TX1 = h("tx-1")
const TX2 = h("tx-2")

type Log = Record<string, unknown> & { blockNumber: string; transactionHash: string }

// A JSON-RPC node with forks. Its eth_getLogs honours only the block range
// and the recipient topic, like a careless or hostile endpoint would.
function fakeNode() {
  const node = {
    chainId: "0x1",
    genesis: MAINNET_GENESIS_HASH,
    head: N0,
    forks: new Map<number, number>(),
    logs: [] as Log[],
    receipts: new Map<string, unknown>(),
    down: false,
    hang: false,
    calls: [] as { method: string; params: unknown[] }[],
  }
  const blockHash = (n: number) => h(`block-${n}-${node.forks.get(n) ?? 0}`)
  const rpc: Rpc = async (method, params) => {
    node.calls.push({ method, params })
    if (node.hang) return new Promise(() => undefined)
    if (node.down) throw new Error("connect ECONNREFUSED https://rpc.example/secret-key")
    switch (method) {
      case "eth_chainId":
        return node.chainId
      case "eth_blockNumber":
        return hex(node.head)
      case "eth_getBlockByNumber": {
        const n = parseInt(params[0] as string, 16)
        if (n === 0) return { hash: node.genesis, number: "0x0", timestamp: "0x0" }
        if (n > node.head) return null
        const timestamp = Math.floor(T0 / 1000) + (n - N0) * 12
        return { hash: blockHash(n), number: hex(n), timestamp: hex(timestamp) }
      }
      case "eth_getLogs": {
        const f = params[0] as { fromBlock: string; toBlock: string; topics: string[] }
        const [from, to] = [parseInt(f.fromBlock, 16), parseInt(f.toBlock, 16)]
        return node.logs.filter((l) => {
          const n = parseInt(l.blockNumber, 16)
          return n >= from && n <= to && (l.topics as string[])[2] === f.topics[2]
        })
      }
      case "eth_getTransactionReceipt":
        return node.receipts.get(params[0] as string) ?? null
    }
    throw new Error("unsupported")
  }
  function include(
    tx: string,
    o: { block: number; amount: bigint; token?: string; status?: string; to?: string },
  ) {
    const log: Log = {
      address: o.token ?? USDT_CONTRACT,
      topics: [TRANSFER_TOPIC, topicOf(PAYER), topicOf(o.to ?? ADDRESS)],
      data: word(o.amount),
      blockNumber: hex(o.block),
      blockHash: blockHash(o.block),
      transactionHash: tx,
      logIndex: "0x3",
      removed: false,
    }
    node.logs.push(log)
    const failed = o.status === "0x0"
    node.receipts.set(tx, {
      transactionHash: tx,
      status: o.status ?? "0x1",
      blockHash: log.blockHash,
      blockNumber: log.blockNumber,
      logs: failed ? [] : [log],
    })
    node.head = Math.max(node.head, o.block)
  }
  // A new block at height n. Its transactions go back to the mempool, unless
  // the node keeps serving a stale receipt.
  function replaceBlock(n: number, staleReceipts = false) {
    node.forks.set(n, (node.forks.get(n) ?? 0) + 1)
    const gone = node.logs.filter((l) => parseInt(l.blockNumber, 16) === n)
    node.logs = node.logs.filter((l) => !gone.includes(l))
    if (!staleReceipts) for (const l of gone) node.receipts.delete(l.transactionHash)
  }
  const count = (method?: string) =>
    node.calls.filter((c) => !method || c.method === method).length
  return { node, rpc, include, replaceBlock, count }
}

function memoryObservations() {
  const docs = new Map<string, ObservationDoc>()
  const copy = <T>(v: T): T => JSON.parse(JSON.stringify(v))
  const store: ObservationStore = {
    async load(key) {
      const doc = docs.get(key)
      return doc ? copy(doc) : null
    },
    async save(doc) {
      const current = docs.get(doc._id)
      if (doc.version === 0 ? current : current?.version !== doc.version) return false
      docs.set(doc._id, copy({ ...doc, version: doc.version + 1 }))
      return true
    },
  }
  return { docs, store }
}

function setup(limits: Record<string, number> = {}) {
  const chain = fakeNode()
  const { docs, store } = memoryObservations()
  const clock = { t: T0 }
  const report = jest.fn()
  const make = () =>
    ethereumUsdtDetector({
      rpc: chain.rpc,
      store,
      now: () => clock.t,
      report,
      limits: { waitMs: 1_000, ...limits },
    })
  const detector = make()
  // Time and the chain move on together.
  const advance = (blocks: number) => {
    clock.t += blocks * 12_000
    chain.node.head += blocks
  }
  // Past the per-sale minimum interval, without new blocks.
  const later = () => {
    clock.t += 5_000
  }
  return { ...chain, docs, store, clock, report, detector, make, advance, later }
}

const row = (o: Partial<Row> = {}): Row => ({
  _id: KEY,
  recipientWalletId: "merchant",
  amountMinor: 125,
  network: "ETHEREUM",
  receiveInfoId: "ri-1",
  address: ADDRESS,
  ...o,
})

describe("Ethereum USDT detector", () => {
  it("sees a canonical transfer to the sale's address, once per interval", async () => {
    const e = setup()
    await e.detector.watch(KEY, ADDRESS.toUpperCase().replace("0X", "0x"))
    expect(await e.detector.detected(row())).toBe(false)

    e.include(TX1, { block: N0 + 1, amount: 1_250_000n })
    // Still inside the interval: answered from cache, no RPC.
    const before = e.count()
    expect(await e.detector.detected(row())).toBe(false)
    expect(e.count()).toBe(before)

    e.later()
    expect(await e.detector.detected(row())).toBe(true)
    expect(e.docs.get(KEY)?.found).toEqual({
      txHash: TX1,
      logIndex: 3,
      blockNumber: N0 + 1,
      blockHash: expect.stringMatching(/^0x[0-9a-f]{64}$/),
      amount: "1250000",
    })
    // The genesis and chain id are checked once, not every look.
    expect(e.count("eth_chainId")).toBe(1)
  })

  it("uses the stored outcome when another observer wins the update", async () => {
    const e = setup()
    await e.detector.watch(KEY, ADDRESS)
    e.include(TX1, { block: N0 + 1, amount: 1_250_000n })
    jest.spyOn(e.store, "save").mockResolvedValueOnce(false)
    expect(await e.detector.detected(row())).toBe(false)
  })

  it("never counts a transfer from before the sale started", async () => {
    const e = setup()
    e.include(TX1, { block: N0 - 1, amount: 1_250_000n })
    await e.detector.watch(KEY, ADDRESS)
    expect(await e.detector.detected(row())).toBe(false)
  })

  it.each([
    ["another token", { token: OTHER_TOKEN }],
    ["a zero amount", { amount: 0n }],
    ["a failed transaction", { status: "0x0" }],
  ])("ignores %s", async (_, o) => {
    const e = setup()
    await e.detector.watch(KEY, ADDRESS)
    e.advance(1)
    e.include(TX1, { block: e.node.head, amount: 1_250_000n, ...o })
    expect(await e.detector.detected(row())).toBe(false)
    expect(e.docs.get(KEY)?.found).toBeUndefined()
  })

  it.each([
    ["chain id", (e: ReturnType<typeof setup>) => (e.node.chainId = "0xaa36a7")],
    ["genesis", (e: ReturnType<typeof setup>) => (e.node.genesis = h("sepolia"))],
  ])("refuses an endpoint with the wrong %s", async (_, misconfigure) => {
    const e = setup()
    misconfigure(e)
    await e.detector.watch(KEY, ADDRESS)
    e.advance(1)
    e.include(TX1, { block: e.node.head, amount: 1_250_000n })
    expect(await e.detector.detected(row())).toBe(false)
    expect(e.report).toHaveBeenCalledWith("chain_wrong_network", {})
    expect(e.count("eth_getLogs")).toBe(0)
  })

  it("records a log the node repeats only once, and shares it across processes", async () => {
    const e = setup()
    await e.detector.watch(KEY, ADDRESS)
    e.advance(1)
    e.include(TX1, { block: e.node.head, amount: 1_250_000n })
    e.node.logs.push({ ...e.node.logs[0] })
    expect(await e.detector.detected(row())).toBe(true)
    expect(e.docs.get(KEY)?.found?.txHash).toBe(TX1)
    // A second process within the interval reads the stored look.
    const calls = e.count()
    expect(await e.make().detected(row())).toBe(true)
    expect(e.count()).toBe(calls)
  })

  it("backfills an outage in bounded log queries", async () => {
    const e = setup()
    await e.detector.watch(KEY, ADDRESS)
    e.node.down = true
    expect(await e.detector.detected(row())).toBe(false)
    expect(JSON.stringify(e.report.mock.calls)).not.toContain("secret")

    e.advance(1_500)
    e.include(TX1, { block: N0 + 1_200, amount: 1_250_000n })
    e.node.down = false
    e.later()
    // The first look covers two 500-block queries; the next carries on from there.
    expect(await e.detector.detected(row())).toBe(false)
    e.later()
    expect(await e.detector.detected(row())).toBe(true)
    const spans = e.node.calls
      .filter((c) => c.method === "eth_getLogs")
      .map((c) => {
        const f = c.params[0] as { fromBlock: string; toBlock: string; address: string }
        expect(f.address).toBe(USDT_CONTRACT)
        return parseInt(f.toBlock, 16) - parseInt(f.fromBlock, 16) + 1
      })
    expect(Math.max(...spans)).toBeLessThanOrEqual(500)
    expect(spans.length).toBe(3)
  })

  it("anchors a checkout published before detection to its creation", async () => {
    const e = setup()
    e.advance(100)
    e.include(TX1, { block: N0 + 50, amount: 1n })
    expect(await e.detector.detected(row({ createdAt: new Date(T0) }))).toBe(true)
  })

  it("starts no history scan for an old checkout it never saw", async () => {
    const e = setup()
    e.clock.t = T0 + 25 * 60 * 60 * 1000
    expect(await e.detector.detected(row({ createdAt: new Date(T0) }))).toBe(false)
    expect(await e.detector.detected(row())).toBe(false)
    expect(e.count()).toBe(0)
  })

  it("keeps a found transfer through outages and age, checking it again", async () => {
    const e = setup()
    await e.detector.watch(KEY, ADDRESS)
    e.advance(1)
    e.include(TX1, { block: e.node.head, amount: 1_250_000n })
    expect(await e.detector.detected(row())).toBe(true)

    e.node.down = true
    e.later()
    expect(await e.detector.detected(row())).toBe(true)

    e.node.down = false
    e.advance(2 * 7_200)
    const logs = e.count("eth_getLogs")
    expect(await e.detector.detected(row())).toBe(true)
    // Confirmed by receipt and block, no new scan.
    expect(e.count("eth_getLogs")).toBe(logs)
  })

  it.each([
    ["dropped to the mempool", false],
    ["still served from a stale receipt", true],
  ])(
    "clears a transfer whose block was replaced (%s), and reinstates its re-inclusion",
    async (_, stale) => {
      const e = setup()
      await e.detector.watch(KEY, ADDRESS)
      e.advance(2)
      const block = e.node.head
      e.include(TX1, { block, amount: 1_250_000n })
      expect(await e.detector.detected(row())).toBe(true)

      e.replaceBlock(block, stale)
      e.later()
      expect(await e.detector.detected(row())).toBe(false)
      expect(e.docs.get(KEY)?.found).toBeUndefined()
      expect(e.report).toHaveBeenCalledWith("chain_transfer_noncanonical", {
        checkout: KEY.slice(0, 12),
      })

      e.advance(3)
      e.include(TX1, { block: block + 2, amount: 1_250_000n })
      e.later()
      expect(await e.detector.detected(row())).toBe(true)
      expect(e.docs.get(KEY)?.found?.blockNumber).toBe(block + 2)
    },
  )

  it("finds a different transfer included in the replacement block", async () => {
    const e = setup()
    await e.detector.watch(KEY, ADDRESS)
    e.advance(2)
    const block = e.node.head
    e.include(TX1, { block, amount: 1_250_000n })
    expect(await e.detector.detected(row())).toBe(true)
    e.replaceBlock(block)
    e.include(TX2, { block, amount: 1_250_000n })
    e.later()
    expect(await e.detector.detected(row())).toBe(true)
    expect(e.docs.get(KEY)?.found?.txHash).toBe(TX2)
  })

  it("answers within its wait and bounds looks in flight", async () => {
    const e = setup({ waitMs: 20, maxInflight: 1 })
    await e.detector.watch(KEY, ADDRESS)
    e.node.hang = true
    const started = Date.now()
    expect(await e.detector.detected(row())).toBe(false)
    expect(Date.now() - started).toBeLessThan(1_000)

    // The one slot is taken: another sale gets its stored answer, no RPC.
    const calls = e.count()
    const other = "d".repeat(64)
    await e.detector.watch(other, ADDRESS)
    expect(await e.detector.detected(row({ _id: other }))).toBe(false)
    expect(e.count()).toBe(calls)
  })

  it("bounds RPC calls per process", async () => {
    const e = setup({ rpcPerSecond: 3 })
    await e.detector.watch(KEY, ADDRESS)
    expect(await e.detector.detected(row())).toBe(false)
    expect(e.count()).toBe(3)
    expect(e.report).toHaveBeenCalledWith("chain_unavailable", {
      checkout: KEY.slice(0, 12),
      reason: "budget",
    })
  })
})
