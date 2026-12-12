import { LockServiceError } from "@domain/lock"
import { CardLoadBusyError, GridInvalidInputError } from "@services/grid/errors"
import { GridCardLoadState } from "@services/mongoose/schema"

import {
  CardLoad,
  cardLoadLogger,
  driveCardLoad,
  raiseCardLoadEvent,
  refundingStep,
} from "./advance"
import { ReconcileDeps } from "./reconcile"
import { defaultLoadDeps } from "./load"

// PLAN section 3, "NEEDS_REVIEW by hand". A person has looked at IBEX and the provider and
// states what happened; only outcomes that fit the state the load stopped in are accepted.
// On TEST, an outcome that moves money needs the owner's word first.

export type CardLoadOutcome =
  | "debited"
  | "not-debited"
  | "credited"
  | "not-credited"
  | "refunded"
  | "not-refunded"

const ALLOWED: Partial<Record<GridCardLoadState, readonly CardLoadOutcome[]>> = {
  PENDING_DEBIT: ["debited", "not-debited"],
  CREDITING: ["credited", "not-credited"],
  REFUNDING: ["refunded", "not-refunded"],
}

export const allowedCardLoadOutcomes = (
  reviewFrom: GridCardLoadState | undefined,
): readonly CardLoadOutcome[] => (reviewFrom ? (ALLOWED[reviewFrom] ?? []) : [])

const setFor = (load: CardLoad, outcome: CardLoadOutcome, now: Date) => {
  switch (outcome) {
    case "debited":
      return { "state": "DEBITED", "debit.payOutcome": "succeeded", "debit.at": now }
    case "not-debited":
      return {
        "state": "FAILED",
        "debit.payOutcome": "failed",
        "failureCode": "RESOLVED_NOT_DEBITED",
      }
    case "credited":
      return { state: "CREDITED" }
    case "not-credited":
      return { state: "REFUNDING", failureCode: "RESOLVED_NOT_CREDITED" }
    case "refunded":
      return { "state": "REFUNDED", "refund.at": now }
    case "not-refunded":
      // The person has proven every earlier refund invoice unpaid.
      return {
        "state": "REFUNDING",
        "refund.invoices": (load.refund?.invoices ?? []).map((invoice) => ({
          paymentHash: invoice.paymentHash,
          expiresAt: invoice.expiresAt,
          payAttemptedAt: invoice.payAttemptedAt,
          payOutcome: "failed",
        })),
      }
  }
}

export const resolveCardLoad = async ({
  loadId,
  outcome,
  deps: given,
}: {
  loadId: string
  outcome: CardLoadOutcome
  deps?: ReconcileDeps
}): Promise<CardLoad | Error> => {
  const deps = given ?? defaultLoadDeps()
  const found = await deps.store.findById(loadId)
  if (found instanceof Error) return found

  const locked = await deps.lock(found.accountId as AccountId, async () => {
    const load = await deps.store.findById(loadId)
    if (load instanceof Error) return load
    if (load.state !== "NEEDS_REVIEW") {
      return new GridInvalidInputError("The load is not waiting for review")
    }
    if (!allowedCardLoadOutcomes(load.reviewFrom).includes(outcome)) {
      return new GridInvalidInputError("That outcome does not fit this load")
    }
    const now = deps.now()
    const moved = await deps.store.transition({
      loadId: load.loadId,
      fromState: load.state,
      version: load.version,
      set: setFor(load, outcome, now),
    })
    if (moved instanceof Error) return moved
    cardLoadLogger().info(
      {
        loadId: load.loadId,
        accountId: load.accountId,
        amountCents: load.amountCents,
        from: load.state,
        to: moved.state,
        reviewFrom: load.reviewFrom,
        outcome,
      },
      "card load resolved by hand",
    )
    if (moved.state === "REFUNDED") {
      raiseCardLoadEvent(deps, moved, {
        phase: "refunded",
        status: "success",
        step: "resolve",
        code: outcome,
      })
    }
    // One fresh refund round the person has allowed, past the round limit.
    if (outcome === "not-refunded") {
      const { load: after } = await refundingStep(deps, moved, now, { extraRound: true })
      return after
    }
    if (!moved.open) return moved
    return driveCardLoad(deps, moved, "reconcile", now)
  })
  if (locked instanceof Error) {
    return locked instanceof LockServiceError
      ? new CardLoadBusyError("The load is busy")
      : locked
  }
  return locked
}
