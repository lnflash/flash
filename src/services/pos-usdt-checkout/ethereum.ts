import axios from "axios"

import type { ChainDetector } from "@app/pos-usdt-checkout/checkout"
import { ethereumUsdtDetector, Rpc } from "@app/pos-usdt-checkout/ethereum-detector"
import { baseLogger } from "@services/logger"

import { posUsdtObservationStore } from "./observation-store"

const logger = baseLogger.child({ module: "pos-usdt-ethereum" })

/**
 * Early Ethereum detection for POS USDT checkout. Off unless every one holds:
 *
 *   POS_USDT_ETH_DETECTION_ENABLED  "true"
 *   POS_USDT_ETH_RPC_URL            the one https JSON-RPC endpoint to ask
 *                                   (server config only; never from a caller,
 *                                   never logged)
 *   POS_USDT_ETH_RPC_TIMEOUT_MS     optional, 250..10000, default 2500
 *
 * Off or misconfigured, checkouts behave exactly as before: IBEX only.
 */
const DEFAULT_TIMEOUT_MS = 2_500
const MAX_RESPONSE_BYTES = 2_000_000

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v)

/** JSON-RPC over https to one pinned endpoint. Errors never carry the URL. */
export function ethereumRpc(url: string, timeoutMs: number): Rpc {
  let id = 0
  return async (method, params) => {
    const sent = ++id
    let body: unknown
    try {
      const res = await axios.post(
        url,
        { jsonrpc: "2.0", id: sent, method, params },
        {
          timeout: timeoutMs,
          signal: AbortSignal.timeout(timeoutMs),
          maxRedirects: 0,
          maxContentLength: MAX_RESPONSE_BYTES,
          headers: { "Content-Type": "application/json" },
          validateStatus: (s) => s === 200,
        },
      )
      body = res.data
    } catch {
      throw new Error(`Ethereum RPC ${method} unavailable`)
    }
    if (
      !isRecord(body) ||
      body.id !== sent ||
      body.error !== undefined ||
      !("result" in body)
    )
      throw new Error(`Ethereum RPC ${method} refused`)
    return body.result
  }
}

function timeoutOf(raw: string | undefined) {
  const text = (raw || "").trim()
  if (!text) return DEFAULT_TIMEOUT_MS
  const n = Number(text)
  return Number.isInteger(n) && n >= 250 && n <= 10_000 ? n : undefined
}

/**
 * The configured Flash RPC under the same gates as detection, or null. Making
 * it calls nothing; each use is one read-only JSON-RPC request.
 */
export function flashEthereumRpc(env: NodeJS.ProcessEnv = process.env): Rpc | null {
  if (env.POS_USDT_ETH_DETECTION_ENABLED !== "true") return null
  let url: URL
  try {
    url = new URL((env.POS_USDT_ETH_RPC_URL || "").trim())
  } catch {
    logger.warn("POS USDT Ethereum detection off: POS_USDT_ETH_RPC_URL is not a URL")
    return null
  }
  const timeoutMs = timeoutOf(env.POS_USDT_ETH_RPC_TIMEOUT_MS)
  if (url.protocol !== "https:" || timeoutMs === undefined) {
    logger.warn(
      "POS USDT Ethereum detection off: needs an https POS_USDT_ETH_RPC_URL and a valid POS_USDT_ETH_RPC_TIMEOUT_MS",
    )
    return null
  }
  return ethereumRpc(url.toString(), timeoutMs)
}

function build(env: NodeJS.ProcessEnv): ChainDetector | null {
  const rpc = flashEthereumRpc(env)
  if (!rpc) return null
  return ethereumUsdtDetector({
    rpc,
    store: posUsdtObservationStore,
    now: () => Date.now(),
    report(event, detail) {
      logger.info({ event, ...detail }, "POS USDT Ethereum detection")
    },
  })
}

// One per process: its rate, concurrency and cache bounds are process-wide.
let detector: ChainDetector | null | undefined

export function flashEthereumDetector(): ChainDetector | null {
  if (detector === undefined) detector = build(process.env)
  return detector
}
