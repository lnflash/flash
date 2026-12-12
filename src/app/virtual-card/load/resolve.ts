import { CardLockSignal } from "@app/virtual-card/common"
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
  // In DEBITED no credit was sent: the CREDITING write always comes before the credit.
  DEBITED: ["not-credited"],
  CREDITING: ["credited", "not-credited"],
  REFUNDING: ["refunded", "not-refunded"],
}

export const allowedCardLoadOutcomes = (
  reviewFrom: GridCardLoadState | undefined,
): readonly CardLoadOutcome[] => (reviewFrom ? (ALLOWED[reviewFrom] ?? []) : [])

const isSet = (value: unknown): boolean =>
  value !== undefined && value !== null && value !== ""

// The facts already on the record outrank the person's outcome: an outcome they contradict
// is refused, and nothing moves. Returns the field that refuses it.
export const contradictedBy = (
  load: CardLoad,
  outcome: CardLoadOutcome,
  now: Date,
  paymentHash?: string,
): string | undefined => {
  const debit = load.debit ?? {}
  const credit = load.credit ?? {}
  const invoices = load.refund?.invoices ?? []
  const creditSent = (credit.attempts ?? 0) > 0 || isSet(credit.firstAttemptAt)
  // Outcomes of money calls that came back after the load had moved on: facts too.
  const late = load.lateOutcomes ?? []
  const lateSaid = (step: string, outcomes: string[]) =>
    late.some((o) => o.step === step && outcomes.includes(o.outcome))
  switch (outcome) {
    case "not-debited":
      if (lateSaid("debit", ["succeeded", "settled"])) return "lateOutcomes.debit"
      if (debit.payOutcome === "succeeded") return "debit.payOutcome"
      if (isSet(debit.transactionId)) return "debit.transactionId"
      return undefined
    case "debited":
      if (debit.payOutcome === "failed" || lateSaid("debit", ["failed"])) {
        return "debit.payOutcome"
      }
      return creditSent ? "credit.attempts" : undefined
    case "credited":
      if (load.failureCode === "CREDIT_REJECTED" || lateSaid("credit", ["rejected"])) {
        return "credit.rejected"
      }
      return undefined
    case "not-credited":
      if (lateSaid("credit", ["credited"])) return "lateOutcomes.credit"
      if (isSet(credit.reference)) return "credit.reference"
      if (load.reviewFrom === "DEBITED" && creditSent) return "credit.attempts"
      return undefined
    case "refunded":
      if (!isSet(paymentHash)) return "paymentHash"
      if (!invoices.some((invoice) => invoice.paymentHash === paymentHash)) {
        return "paymentHash"
      }
      return undefined
    case "not-refunded":
      if (lateSaid("refund", ["succeeded", "settled"])) return "lateOutcomes.refund"
      if (invoices.some((invoice) => invoice.payOutcome === "succeeded")) {
        return "refund.invoices.payOutcome"
      }
      if (isSet(load.refund?.transactionId)) return "refund.transactionId"
      // An invoice that has not expired can still be paid by a pay in flight elsewhere.
      if (
        invoices.some(
          (invoice) =>
            invoice.expiresAt === undefined ||
            new Date(invoice.expiresAt).getTime() > now.getTime(),
        )
      ) {
        return "refund.invoices.expiresAt"
      }
      return undefined
    default:
      return undefined
  }
}

const plainInvoices = (load: CardLoad) =>
  (load.refund?.invoices ?? []).map((invoice) => ({
    paymentHash: invoice.paymentHash,
    expiresAt: invoice.expiresAt,
    payAttemptedAt: invoice.payAttemptedAt,
    payOutcome: invoice.payOutcome,
  }))

const setFor = (
  load: CardLoad,
  outcome: CardLoadOutcome,
  now: Date,
  paymentHash?: string,
): Record<string, unknown> => {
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
      // The person found this invoice paid in the Flash wallet's payment history.
      return {
        "state": "REFUNDED",
        "refund.at": now,
        "refund.invoices": plainInvoices(load).map((invoice) =>
          invoice.paymentHash === paymentHash
            ? { ...invoice, payOutcome: "succeeded" }
            : invoice,
        ),
      }
    case "not-refunded":
      // The person has proven every earlier refund invoice unpaid.
      return {
        "state": "REFUNDING",
        "refund.invoices": plainInvoices(load).map((invoice) => ({
          ...invoice,
          payOutcome: "failed",
        })),
      }
  }
}

// What the person must see before acting: the facts on the record, no bolt11.
export const describeCardLoad = (load: CardLoad): string[] => [
  `load ${load.loadId} account ${load.accountId} amount ${load.amountCents} cents ${load.currency}`,
  `state ${load.state} reviewFrom ${load.reviewFrom ?? "-"} reason ${load.reviewReason ?? "-"} failure ${load.failureCode ?? "-"}`,
  `debit hash ${load.debit?.paymentHash ?? "-"} attempted ${load.debit?.payAttemptedAt?.toISOString?.() ?? "-"} outcome ${load.debit?.payOutcome ?? "-"} tx ${load.debit?.transactionId ?? "-"}`,
  `credit attempts ${load.credit?.attempts ?? 0} first ${load.credit?.firstAttemptAt?.toISOString?.() ?? "-"} reference ${load.credit?.reference ?? "-"} code ${load.credit?.code ?? "-"}`,
  ...(load.refund?.invoices ?? []).map(
    (invoice, i) =>
      `refund ${i + 1} hash ${invoice.paymentHash ?? "-"} expires ${invoice.expiresAt?.toISOString?.() ?? "-"} attempted ${invoice.payAttemptedAt?.toISOString?.() ?? "-"} outcome ${invoice.payOutcome ?? "-"}`,
  ),
  `refund tx ${load.refund?.transactionId ?? "-"}`,
  ...(load.lateOutcomes ?? []).map(
    (late) => `late ${late.step} ${late.outcome} from ${late.fromState}`,
  ),
]

export const resolveCardLoad = async ({
  loadId,
  outcome,
  paymentHash,
  deps: given,
}: {
  loadId: string
  outcome: CardLoadOutcome
  // For `refunded`: the refund invoice the person found paid.
  paymentHash?: string
  deps?: ReconcileDeps
}): Promise<CardLoad | Error> => {
  const deps = given ?? defaultLoadDeps()
  const found = await deps.store.findById(loadId)
  if (found instanceof Error) return found

  let ran: CardLoad | Error | undefined
  const locked = await deps.lock(found.accountId as AccountId, async (signal) => {
    ran = await underLock({ ...deps, signal }, loadId, outcome, paymentHash)
    return ran
  })
  if (ran !== undefined) {
    if (locked instanceof Error && locked !== ran) {
      cardLoadLogger().warn(
        { loadId, errorName: locked.name },
        "card load lock error after the resolve ran",
      )
    }
    return ran
  }
  if (locked instanceof LockServiceError) return new CardLoadBusyError("The load is busy")
  return locked
}

const underLock = async (
  deps: ReconcileDeps & { signal?: CardLockSignal },
  loadId: string,
  outcome: CardLoadOutcome,
  paymentHash: string | undefined,
): Promise<CardLoad | Error> => {
  const load = await deps.store.findById(loadId)
  if (load instanceof Error) return load
  if (load.state !== "NEEDS_REVIEW") {
    return new GridInvalidInputError("The load is not waiting for review")
  }
  if (!allowedCardLoadOutcomes(load.reviewFrom).includes(outcome)) {
    return new GridInvalidInputError("That outcome does not fit this load")
  }
  const now = deps.now()
  const field = contradictedBy(load, outcome, now, paymentHash)
  if (field !== undefined) {
    return new GridInvalidInputError(`The record contradicts that outcome: ${field}`)
  }
  const moved = await deps.store.transition({
    loadId: load.loadId,
    fromState: load.state,
    version: load.version,
    set: setFor(load, outcome, now, paymentHash),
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
      paymentHash,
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
}
