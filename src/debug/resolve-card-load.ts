/**
 * Settles a card load that stopped in NEEDS_REVIEW, after a person has checked IBEX and the
 * card provider by hand.
 *
 * how to run:
 *
 * . ./.envrc && yarn ts-node --files -r tsconfig-paths/register src/debug/resolve-card-load.ts --load <loadId> --outcome <outcome> [--hash <paymentHash>] [--yes]
 *
 * <outcome>: debited | not-debited (stopped in PENDING_DEBIT), not-credited (stopped in
 * DEBITED), credited | not-credited (stopped in CREDITING), refunded | not-refunded (stopped
 * in REFUNDING). `refunded` needs --hash: the refund invoice found paid in the Flash wallet's
 * outgoing payments. Without --yes it only prints the load's facts and acts on nothing.
 */
import {
  CardLoadOutcome,
  describeCardLoad,
  resolveCardLoad,
} from "@app/virtual-card/load/resolve"
import { setupMongoConnection } from "@services/mongodb"
import { findCardLoadById } from "@services/mongoose/grid-card-loads"

const OUTCOMES: readonly CardLoadOutcome[] = [
  "debited",
  "not-debited",
  "credited",
  "not-credited",
  "refunded",
  "not-refunded",
]

const argOf = (name: string): string | undefined => {
  const index = process.argv.indexOf(name)
  return index >= 0 ? process.argv[index + 1] : undefined
}

const main = async (): Promise<number> => {
  console.log("On TEST, an outcome that moves money needs the owner's word first.")
  const loadId = argOf("--load")
  const outcome = argOf("--outcome")
  const paymentHash = argOf("--hash")
  const confirmed = process.argv.includes("--yes")
  if (!loadId || !outcome || !OUTCOMES.includes(outcome as CardLoadOutcome)) {
    console.error("usage: --load <loadId> --outcome <" + OUTCOMES.join(" | ") + ">")
    return 2
  }
  const mongoose = await setupMongoConnection()
  try {
    const load = await findCardLoadById(loadId)
    if (load instanceof Error) {
      console.error("not found:", load.name)
      return 1
    }
    for (const line of describeCardLoad(load)) console.log(line)
    if (!confirmed) {
      console.log("Nothing done. Run again with --yes to apply", outcome)
      return 0
    }
    const result = await resolveCardLoad({
      loadId,
      outcome: outcome as CardLoadOutcome,
      paymentHash,
    })
    if (result instanceof Error) {
      console.error("refused:", result.name, result.message)
      return 1
    }
    console.log("load", result.loadId, "is now", result.state)
    return 0
  } finally {
    await mongoose.connection.close()
  }
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    console.error("failed:", err instanceof Error ? err.name : "unknown")
    process.exit(1)
  })
