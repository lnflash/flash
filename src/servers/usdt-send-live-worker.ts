/**
 * USDT send settlement worker. A long-running process of its own, apart
 * from the API (same convention as pos-usdt-live-worker.ts): leases open live
 * sends and advances them (src/app/usdt-send/live-worker.ts).
 *
 * Does nothing, opens no connection and exits 0 unless a policy reconciles
 * (services/usdt-send usdtSendLiveWorkerFor). TEST: only a stage that can move
 * money. Production IBEX: whatever USDT_SEND_MODE and stage say, as long as
 * USDT_SEND_PRODUCTION_CLEARING_ACCOUNT_ID names the trusted clearing
 * account; it advances only production rows, and without payment authority
 * (off, private quotes, killed, expired, unaccepted) it only reads back and
 * settles legs already started: no new debit, payout or refund.
 *
 * Run: node lib/servers/usdt-send-live-worker.js  (same config as the API)
 */

import { rmSync, writeFileSync } from "fs"

import { baseLogger } from "@services/logger"
import { setupMongoConnection } from "@services/mongodb"
import { usdtSendLiveWorkerFor } from "@services/usdt-send"

import { sleep } from "@utils"

const logger = baseLogger.child({ module: "usdt-send-live-worker" })

const IDLE_MS = 5_000
const ERROR_MS = 15_000

export async function runUsdtSendLiveWorker(signal: { stopped: boolean }) {
  const readyFile = process.env.USDT_SEND_WORKER_READY_FILE
  if (readyFile) rmSync(readyFile, { force: true })
  const found = usdtSendLiveWorkerFor()
  if (!found.ok) {
    logger.info({ reason: found.reason }, "USDT send live worker is off; idle")
    return 0
  }
  const mongoose = await setupMongoConnection()
  try {
    if (readyFile) writeFileSync(readyFile, "ready", { mode: 0o600 })
    logger.info("USDT send live worker started")
    while (!signal.stopped) {
      try {
        const totals = await found.worker.runDue({ stopped: () => signal.stopped })
        if (totals.claimed) logger.info({ totals }, "USDT send live worker pass")
        if (totals.claimed === 0) await sleep(IDLE_MS)
      } catch (error) {
        // Store unreachable and the like. Nothing is lost: due work stays due.
        logger.warn({ errorName: (error as Error)?.name }, "USDT send live pass failed")
        await sleep(ERROR_MS)
      }
    }
  } finally {
    if (readyFile) rmSync(readyFile, { force: true })
    await mongoose.connection.close()
  }
  return 0
}

if (require.main === module) {
  const signal = { stopped: false }
  for (const event of ["SIGTERM", "SIGINT"])
    process.on(event, () => {
      signal.stopped = true
    })
  runUsdtSendLiveWorker(signal)
    .then((code) => process.exit(code))
    .catch(() => {
      logger.error("USDT send live worker could not start")
      process.exit(1)
    })
}
