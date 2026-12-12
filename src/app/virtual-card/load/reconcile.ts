import { GridConfig } from "@config"
import { redis } from "@services/redis"

import {
  CardLoad,
  cardLoadLogger,
  driveCardLoad,
  reviewAfterMs,
  sendToReview,
} from "./advance"
import { defaultLoadDeps, LoadDeps } from "./load"

// PLAN section 3, "Never guess". The reconciler runs whatever `load.enabled` says: open
// loads always reach an end.

const UNTOUCHED_MS = 30 * 1000
const ROUND_LIMIT = 20
// Shorter than the round interval, so a load waiting on an unknown is looked at again on a
// later round; the account lock already keeps two reconcilers apart.
const LEASE_MS = 25 * 1000
const STUCK_FACTOR = 3

export type ReconcileDeps = Pick<
  LoadDeps,
  "store" | "cash" | "rail" | "notify" | "now" | "lock"
>

export type ReconcileResult = {
  examined: number
  skipped: number
  advanced: number
}

const reconcileOne = async (
  deps: ReconcileDeps,
  due: CardLoad,
  now: Date,
): Promise<"skipped" | "advanced"> => {
  const locked = await deps.lock(due.accountId as AccountId, async (signal) => {
    const held = { ...deps, signal }
    const fresh = await deps.store.findById(due.loadId)
    if (fresh instanceof Error || !fresh.open || fresh.state === "NEEDS_REVIEW") {
      return "skipped" as const
    }
    const leased = await deps.store.takeLease({
      loadId: fresh.loadId,
      version: fresh.version,
      until: new Date(now.getTime() + LEASE_MS),
      now,
    })
    if (leased instanceof Error) return "skipped" as const

    // Checked before the per-state rules: anything open this long goes to a person.
    const age = now.getTime() - new Date(leased.createdAt).getTime()
    if (age > STUCK_FACTOR * reviewAfterMs()) {
      await sendToReview(held, leased, "stuck")
      return "advanced" as const
    }
    await driveCardLoad(held, leased, "reconcile", now)
    return "advanced" as const
  })
  // A busy account lock: a request holds this load; skip it this round.
  if (locked instanceof Error) return "skipped"
  return locked
}

export const reconcileCardLoads = async ({
  now,
  deps: given,
}: {
  now: Date
  deps?: ReconcileDeps
}): Promise<ReconcileResult | Error> => {
  const deps = given ?? defaultLoadDeps()
  const due = await deps.store.listDue({
    olderThan: new Date(now.getTime() - UNTOUCHED_MS),
    now,
    limit: ROUND_LIMIT,
  })
  if (due instanceof Error) return due
  const result: ReconcileResult = { examined: due.length, skipped: 0, advanced: 0 }
  for (const load of due) {
    let outcome: "skipped" | "advanced"
    try {
      outcome = await reconcileOne(deps, load, now)
    } catch (err) {
      cardLoadLogger().error(
        { loadId: load.loadId, errorName: err instanceof Error ? err.name : "unknown" },
        "card load reconcile errored",
      )
      outcome = "skipped"
    }
    result[outcome] += 1
  }
  return result
}

// ---------- the loop ----------

const LEASE_KEY = "virtual-card:load-reconcile"
const DEFAULT_INTERVAL_MS = 30 * 1000

const intervalMs = (): number => {
  const configured = GridConfig.load?.reconcileIntervalMs
  return typeof configured === "number" && configured > 0
    ? configured
    : DEFAULT_INTERVAL_MS
}

// One round per interval across all replicas: a Redis NX lease that expires just before the
// next one is due. Fail-open, like the split loop: a duplicate round is harmless, because
// every load is taken under the account lock and a lease, and every write is compare-and-set.
const claimRoundLease = async (ms: number): Promise<boolean> => {
  const ttlSeconds = Math.max(1, Math.floor((ms * 0.9) / 1000))
  try {
    return (await redis.set(LEASE_KEY, "1", "EX", ttlSeconds, "NX")) === "OK"
  } catch {
    cardLoadLogger().warn("card load loop: round lease unavailable, running anyway")
    return true
  }
}

export type CardLoadReconcileLoop = {
  // No further round starts; resolves once the round in flight has finished.
  stop: () => Promise<void>
}

export const startCardLoadReconcileLoop = (): CardLoadReconcileLoop | undefined => {
  if (GridConfig.enabled !== true) return undefined
  const ms = intervalMs()
  let stopping = false
  let inFlight: Promise<void> | null = null

  const round = async (): Promise<void> => {
    if (!(await claimRoundLease(ms))) return
    if (stopping) return
    const result = await reconcileCardLoads({ now: new Date() })
    if (result instanceof Error) {
      cardLoadLogger().error({ errorName: result.name }, "card load loop: round failed")
    } else if (result.examined > 0) {
      cardLoadLogger().info({ result }, "card load loop: round finished")
    }
  }

  const fire = () => {
    if (stopping || inFlight) return
    inFlight = round()
      .catch((err) =>
        cardLoadLogger().error(
          { errorName: err instanceof Error ? err.name : "unknown" },
          "card load loop: round errored",
        ),
      )
      .finally(() => {
        inFlight = null
      })
  }

  const firstRun = setTimeout(fire, ms)
  firstRun.unref()
  const timer = setInterval(fire, ms)
  timer.unref()
  cardLoadLogger().info({ intervalMs: ms }, "card load loop started")

  const stop = async (): Promise<void> => {
    stopping = true
    clearTimeout(firstRun)
    clearInterval(timer)
    if (inFlight) await inFlight
    cardLoadLogger().info("card load loop stopped")
  }
  return { stop }
}

const SHUTDOWN_SIGNALS: NodeJS.Signals[] = ["SIGTERM", "SIGINT"]
// Below the pod's 30 s termination grace period.
const SHUTDOWN_TIMEOUT_MS = 25_000

// On SIGTERM or SIGINT, stops the loop and lets the round in flight finish (bounded), then
// hands the signal back so the process dies as it would have without this hook. This is a
// best effort, not a promise of 25 s: another shutdown hook in the same process (the login
// code's, for one) may re-raise the signal sooner and end the round mid-way. That is safe:
// every step is written before its money call and the next round picks the load up.
export const stopCardLoadReconcileLoopOnShutdown = (
  loop: CardLoadReconcileLoop,
  { timeoutMs = SHUTDOWN_TIMEOUT_MS }: { timeoutMs?: number } = {},
): void => {
  const onSignal = (signal: NodeJS.Signals): void => {
    for (const s of SHUTDOWN_SIGNALS) process.removeListener(s, onSignal)
    cardLoadLogger().info({ signal }, "card load loop: stopping for shutdown")
    Promise.race([
      loop.stop(),
      new Promise<void>((resolve) => setTimeout(resolve, timeoutMs).unref()),
    ])
      .catch(() => cardLoadLogger().error("card load loop: stop failed"))
      .then(() => process.kill(process.pid, signal))
  }
  for (const s of SHUTDOWN_SIGNALS) process.on(s, onSignal)
}
