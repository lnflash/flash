import {
  MAINNET_GENESIS_HASH,
  Rpc,
  TRANSFER_TOPIC,
  USDT_CONTRACT,
} from "@app/pos-usdt-checkout/ethereum-detector"

/**
 * Read-only Ethereum check that one approved USDT send reached its recipient.
 *
 * IBEX saying "completed" with a transaction hash is never enough to finalize.
 * Before COMPLETED, this asks the configured Flash RPC (the POS observer's
 * pinned https endpoint) about this exact transaction:
 *
 *   - the node is Ethereum mainnet: chain id 1 and the mainnet genesis hash,
 *     or, where the tier prunes genesis, the checkpoint below;
 *   - the receipt is this transaction's, successful;
 *   - its block is at or below the node's finalized height, and the canonical
 *     block at that height is the receipt's block;
 *   - the Tether USDT Transfer logs touching the recipient, all in this
 *     transaction and block and none removed or repeated, net exactly the
 *     approved amount in six-decimal token units (a fee taken out of the
 *     amount does not match).
 *
 * Anything missing, unreadable or different is "not proven": the caller
 * keeps the send open. Nothing here infers a failure or a refund, and
 * nothing here writes to the chain or the provider.
 *
 * Source of final data: the node's own "finalized" block tag (post-merge
 * consensus finality), read in the same pass as the receipt.
 */

// Mainnet block 0x1949461. The Flash TEST observer read this hash on a node
// that also returned the mainnet genesis (2026-11-28 funded POS evidence).
// Used only when the node does not serve block 0.
export const MAINNET_CHECKPOINT = {
  number: "0x1949461",
  hash: "0x1b001997b7e0bd9adff1bd38baf70f156c3e1a5ec44cd7b272d740245f779983",
}

export type ChainProof =
  | { ok: true; blockNumber: string; blockHash: string; finalized: string }
  | { ok: false; reason: string }

export type ChainVerifier = (expect: {
  txHash: string
  address: string
  amountMicro: bigint
}) => Promise<ChainProof>

const HASH = /^0x[0-9a-f]{64}$/
const QUANTITY = /^0x(?:0|[1-9a-f][0-9a-f]*)$/
const ADDRESS_TOPIC = /^0x0{24}[0-9a-f]{40}$/

const lower = (v: unknown) => (typeof v === "string" ? v.toLowerCase() : undefined)
const record = (v: unknown): Record<string, unknown> | undefined =>
  typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined

class Unproven extends Error {}
const must = (condition: unknown, reason: string) => {
  if (!condition) throw new Unproven(reason)
}

export function ethereumRecipientVerifier(rpc: Rpc): ChainVerifier {
  const block = async (tag: string) =>
    record(await rpc("eth_getBlockByNumber", [tag, false]))

  async function onMainnet() {
    must((await rpc("eth_chainId", [])) === "0x1", "network")
    const genesis = await block("0x0").catch(() => undefined)
    if (genesis) return must(lower(genesis.hash) === MAINNET_GENESIS_HASH, "network")
    const checkpoint = await block(MAINNET_CHECKPOINT.number)
    must(lower(checkpoint?.hash) === MAINNET_CHECKPOINT.hash, "network")
  }

  return async ({ txHash, address, amountMicro }) => {
    try {
      const tx = lower(txHash)!
      const recipient = lower(address)!
      must(HASH.test(tx), "tx_hash")
      must(/^0x[0-9a-f]{40}$/.test(recipient), "address")
      must(amountMicro > 0n, "amount")
      await onMainnet()

      const receipt = record(await rpc("eth_getTransactionReceipt", [tx]))
      must(receipt, "receipt_missing")
      must(receipt!.status === "0x1", "receipt_failed")
      must(lower(receipt!.transactionHash) === tx, "receipt_hash")
      const height = lower(receipt!.blockNumber)
      const blockHash = lower(receipt!.blockHash)
      must(
        height && QUANTITY.test(height) && blockHash && HASH.test(blockHash),
        "receipt_block",
      )

      // Finalized first: once the height is final, the block read next cannot move.
      const finalized = lower((await block("finalized"))?.number)
      must(finalized && QUANTITY.test(finalized), "finalized_unknown")
      must(BigInt(height!) <= BigInt(finalized!), "not_final")
      const canonical = await block(height!)
      must(
        lower(canonical?.number) === height && lower(canonical?.hash) === blockHash,
        "noncanonical",
      )

      const target = "0x" + "0".repeat(24) + recipient.slice(2)
      const logs = Array.isArray(receipt!.logs) ? receipt!.logs : []
      const seen = new Set<string>()
      let net = 0n
      let matched = 0
      for (const raw of logs) {
        const log = record(raw)
        const topics = Array.isArray(log?.topics) ? log!.topics.map(lower) : []
        if (lower(log?.address) !== USDT_CONTRACT || topics[0] !== TRANSFER_TOPIC)
          continue
        must(
          topics.length === 3 && topics.slice(1).every((t) => t && ADDRESS_TOPIC.test(t)),
          "log_topics",
        )
        if (topics[1] !== target && topics[2] !== target) continue
        must(
          log!.removed === false &&
            lower(log!.transactionHash) === tx &&
            lower(log!.blockHash) === blockHash &&
            lower(log!.blockNumber) === height,
          "log_displaced",
        )
        const index = lower(log!.logIndex)
        must(index && QUANTITY.test(index) && !seen.has(index), "log_duplicate")
        seen.add(index!)
        const data = lower(log!.data)
        must(data && HASH.test(data), "log_amount")
        const amount = BigInt(data!)
        if (topics[2] === target) net += amount
        if (topics[1] === target) net -= amount
        matched++
      }
      must(matched > 0, "no_transfer")
      must(net === amountMicro, "amount_mismatch")
      return {
        ok: true,
        blockNumber: height!,
        blockHash: blockHash!,
        finalized: finalized!,
      }
    } catch (error) {
      return {
        ok: false,
        reason: error instanceof Unproven ? error.message : "rpc_unavailable",
      }
    }
  }
}
