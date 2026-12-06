import { randomUUID } from "crypto"

import {
  LivePilotPolicy,
  liveReconciles,
  LiveSendStore,
  UsdtLiveSendService,
} from "./live-send"

/**
 * Server-driven progress of open live sends (the pilot's `advance`).
 * Same shape as the POS live update outbox: lease a few due records, work
 * them one at a time, release.
 *
 *   - Runs only while the policy reconciles (liveReconciles). TEST: the
 *     broad funded gates, or a single-transfer permit that then carries only
 *     its own send; off, quote-only and a locked funded stage claim nothing.
 *     Production: also a recovery-only policy naming the trusted clearing
 *     account, which reads back and settles started legs but never starts a
 *     debit, payout or refund (live-send.ts payCovers).
 *   - Fairness: least recently checked first; each pass touches checkedAt, so
 *     a send is not looked at again for WORKER_CADENCE_MS.
 *   - Bounded provider work: at most `limit` (≤ WORKER_MAX_BATCH) sends per
 *     pass, sequentially; each step's own calls are bounded in live-send.ts.
 *   - Crash: the lease lapses after WORKER_LEASE_MS and another worker picks
 *     the send up. The lease only spreads work; every money move is guarded by
 *     its own compare-and-set (payStartedAt, COLLECTED → DISPATCHING), so a
 *     restart never repeats a pay or a crypto send.
 *   - Killed (USDT_SEND_LIVE_KILL): reads and reconciliation continue; no
 *     dispatch and no new refund (live-send.ts).
 */

export const WORKER_CADENCE_MS = 30_000
export const WORKER_LEASE_MS = 5 * 60_000
export const WORKER_MAX_BATCH = 10

export type LiveWorkerTotals = { claimed: number; advanced: number; errors: number }

export function usdtSendLiveWorker(d: {
  service: Pick<UsdtLiveSendService, "advance">
  store: Pick<LiveSendStore, "claimDue" | "release">
  policy: LivePilotPolicy
  now?: () => Date
  newId?: () => string
  report?: (event: string, data: Record<string, unknown>) => void
}) {
  const now = d.now ?? (() => new Date())
  const newId = d.newId ?? randomUUID
  const report = d.report ?? (() => undefined)

  /** One pass. `stopped` is checked between sends; unworked leases are freed. */
  async function runDue(
    opts: { limit?: number; stopped?: () => boolean } = {},
  ): Promise<LiveWorkerTotals> {
    const totals: LiveWorkerTotals = { claimed: 0, advanced: 0, errors: 0 }
    if (!liveReconciles(d.policy)) return totals
    const limit = Math.max(1, Math.min(WORKER_MAX_BATCH, opts.limit ?? WORKER_MAX_BATCH))
    const at = now()
    const lease = newId()
    const due = await d.store.claimDue({
      now: at,
      lease,
      leaseMs: WORKER_LEASE_MS,
      dueBefore: new Date(at.getTime() - WORKER_CADENCE_MS),
      limit,
    })
    totals.claimed = due.length
    for (const send of due) {
      try {
        if (opts.stopped?.()) continue
        await d.service.advance(send.accountId, send.id)
        totals.advanced++
      } catch (error) {
        totals.errors++
        report("worker_advance_failed", {
          sendId: send.id,
          errorName: (error as Error)?.name,
        })
      } finally {
        await d.store.release(send.id, lease).catch(() => undefined)
      }
    }
    return totals
  }

  return { runDue }
}

export type UsdtSendLiveWorker = ReturnType<typeof usdtSendLiveWorker>
