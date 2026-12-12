import { GridConfig } from "@config"
import { CardLockSignal } from "@app/virtual-card/common"
import { OpsEvent } from "@services/alerts/ops-events"
import { CardFundingRail, RailOutcome } from "@services/grid/funding-rail"
import { baseLogger } from "@services/logger"
import {
  CardLoadLateOutcomeError,
  CardLoadLease,
  CardLoadReview,
  CardLoadTransition,
} from "@services/mongoose/grid-card-loads"
import {
  GridCardLoadPayOutcome,
  GridCardLoadState,
  IGridCardLoadRecord,
  IGridCardLoadRefundInvoiceRecord,
} from "@services/mongoose/schema"

import {
  CashLegDeps,
  checkInvoice,
  mintDebitInvoice,
  mintRefundInvoice,
  payDebit,
  payRefund,
  PayOutcome,
} from "./cash-leg"

// PLAN section 3: one step per state, shared by the request, the reconciler and the resolve
// by hand. The rule above every other: an answer that cannot tell paid from unpaid, or
// credited from not credited, is unknown; unknown never ends in FAILED, never refunds and
// never mints a second refund invoice. It waits, then goes to NEEDS_REVIEW.

export type CardLoad = IGridCardLoadRecord

export type CardLoadStore = {
  insert: (record: CardLoad) => Promise<CardLoad | Error>
  findById: (loadId: string) => Promise<CardLoad | Error>
  findByClientKey: (accountId: string, clientKey: string) => Promise<CardLoad | Error>
  transition: (transition: CardLoadTransition) => Promise<CardLoad | Error>
  forceReview: (review: CardLoadReview) => Promise<CardLoad | Error>
  takeLease: (lease: CardLoadLease) => Promise<CardLoad | Error>
  listDue: (args: {
    olderThan: Date
    now: Date
    limit: number
  }) => Promise<CardLoad[] | Error>
  sumSince: (args: { accountId: string; since: Date }) => Promise<number | Error>
}

export type AdvanceDeps = {
  store: CardLoadStore
  cash: CashLegDeps
  rail: () => CardFundingRail | undefined
  notify: (event: OpsEvent) => void
  now: () => Date
  // The account lock's abort signal, when the caller holds the lock.
  signal?: CardLockSignal
}

// "request": the load's own request, which alone holds a debit bolt11 in memory and so is
// the only one that may pay a debit. "reconcile": the loop and the resolve by hand.
export type StepMode = "request" | "reconcile"

export type StepResult = { load: CardLoad; go: boolean }

export const MAX_REFUND_ROUNDS = 3
const MAX_STEPS = 12
const DEFAULT_REVIEW_AFTER_MS = 10 * 60 * 1000

export const creditKeyOf = (loadId: string): string => `flash-load-${loadId}`

export const reviewAfterMs = (): number => {
  const configured = GridConfig.load?.reviewAfterMs
  return typeof configured === "number" && configured > 0
    ? configured
    : DEFAULT_REVIEW_AFTER_MS
}

// Logs ids, amounts, states, hashes, outcome kinds and codes only. Never a bolt11, a
// preimage, a client key, a body or anything about the person.
export const cardLoadLogger = () => baseLogger.child({ module: "card-load" })

const logMove = (
  load: CardLoad,
  to: GridCardLoadState,
  extra: Record<string, unknown> = {},
): void => {
  cardLoadLogger().info(
    {
      loadId: load.loadId,
      accountId: load.accountId,
      amountCents: load.amountCents,
      route: load.route,
      from: load.state,
      to,
      ...extra,
    },
    "card load",
  )
}

export const raiseCardLoadEvent = (
  deps: Pick<AdvanceDeps, "notify">,
  load: Pick<CardLoad, "loadId" | "accountId" | "amountCents" | "state">,
  {
    phase,
    status,
    step,
    code,
    meta = {},
  }: {
    phase: string
    status: OpsEvent["status"]
    step?: string
    code?: string
    meta?: Record<string, string>
  },
): void => {
  try {
    deps.notify({
      flow: "card-load",
      phase,
      status,
      accountId: load.accountId,
      amount: { value: (load.amountCents / 100).toFixed(2), currency: "USD" },
      step,
      error: code,
      meta: { loadId: load.loadId, state: load.state, ...meta },
    })
  } catch {
    // An ops event never stops the money path.
  }
}

const move = (
  deps: AdvanceDeps,
  load: CardLoad,
  set: Record<string, unknown>,
): Promise<CardLoad | Error> =>
  deps.store.transition({
    loadId: load.loadId,
    fromState: load.state,
    version: load.version,
    set,
  })

// A plain move: no money call came before it, so a lost write drops nothing that the next
// round cannot learn again.
const moveOrStay = async (
  deps: AdvanceDeps,
  load: CardLoad,
  set: Record<string, unknown>,
  extra: Record<string, unknown> = {},
): Promise<CardLoad | undefined> => {
  const moved = await move(deps, load, set)
  if (moved instanceof Error) {
    cardLoadLogger().warn(
      { loadId: load.loadId, from: load.state, errorName: moved.name },
      "card load write lost",
    )
    return undefined
  }
  logMove(load, moved.state, extra)
  return moved
}

// Loads returned after a lost write: the step that got one goes no further.
const halted = new WeakSet<CardLoad>()
const goOn = (load: CardLoad): boolean => !halted.has(load)

// After a pay or a credit the outcome is a fact that must never be dropped. A lost or
// failed compare-and-set forces NEEDS_REVIEW, but only while the load is still in the state
// this actor saw; when another actor has moved it on, the outcome is kept beside the load
// (`lateOutcomes`) and the state is left alone. Either way an ops event is raised, even
// when the forced write fails too.
const recordAfterMoney = async (
  deps: AdvanceDeps,
  load: CardLoad,
  step: string,
  outcomeKind: string,
  set: Record<string, unknown>,
  extra: Record<string, unknown> = {},
): Promise<CardLoad> => {
  const written = await move(deps, load, set)
  if (!(written instanceof Error)) {
    logMove(load, written.state, { outcome: outcomeKind, ...extra })
    return written
  }
  const facts: Record<string, unknown> = { ...set }
  delete facts.state
  delete facts.reviewFrom
  delete facts.reviewReason
  const ids = defined({
    paymentHash: typeof extra.paymentHash === "string" ? extra.paymentHash : undefined,
    transactionId:
      typeof extra.transactionId === "string" ? extra.transactionId : undefined,
    reference:
      typeof set["credit.reference"] === "string" ? set["credit.reference"] : undefined,
  }) as { paymentHash?: string; transactionId?: string; reference?: string }
  const forced = await deps.store.forceReview({
    loadId: load.loadId,
    set: facts,
    reviewFrom: load.state,
    version: load.version,
    reason: "lost-write",
    late: { step, outcome: outcomeKind, at: deps.now(), ...ids },
  })
  const late = forced instanceof CardLoadLateOutcomeError
  raiseCardLoadEvent(deps, load, {
    phase: late ? "late-outcome" : "needs-review",
    status: "failed",
    step,
    code: late ? "LATE_OUTCOME" : "LOST_WRITE",
    meta: {
      outcome: outcomeKind,
      reason: "lost-write",
      forced: late ? "kept-beside" : forced instanceof Error ? "failed" : "written",
      ...ids,
    },
  })
  if (forced instanceof Error) {
    cardLoadLogger()[late ? "warn" : "error"](
      {
        loadId: load.loadId,
        from: load.state,
        step,
        outcome: outcomeKind,
        errorName: forced.name,
        ...ids,
      },
      late
        ? "card load outcome kept beside a load that moved on"
        : "card load outcome could not be written",
    )
    const fresh = late ? await deps.store.findById(load.loadId) : load
    const answer = fresh instanceof Error ? load : fresh
    halted.add(answer)
    return answer
  }
  logMove(load, forced.state, { outcome: outcomeKind, reason: "lost-write", ...extra })
  halted.add(forced)
  return forced
}

// redlock's signal turns aborted when the account lock could not be extended. From then on
// another actor may hold it: no further attempt write, so no further pay or credit.
const lockLost = (deps: AdvanceDeps, load: CardLoad, step: string): boolean => {
  if (deps.signal?.aborted !== true) return false
  cardLoadLogger().warn(
    { loadId: load.loadId, state: load.state, step, reason: "lock-lost" },
    "card load stopped: lock lost",
  )
  return true
}

export const sendToReview = async (
  deps: AdvanceDeps,
  load: CardLoad,
  reason: string,
): Promise<StepResult> => {
  const moved = await moveOrStay(
    deps,
    load,
    { state: "NEEDS_REVIEW", reviewFrom: load.state, reviewReason: reason },
    { reason },
  )
  if (moved === undefined) return { load, go: false }
  raiseCardLoadEvent(deps, load, {
    phase: "needs-review",
    status: "failed",
    step: load.state,
    code: reason,
    meta: { reason },
  })
  return { load: moved, go: false }
}

const waitOrReview = (
  deps: AdvanceDeps,
  load: CardLoad,
  since: Date | undefined,
  now: Date,
  reason: string,
): Promise<StepResult> | StepResult => {
  const from = since ?? load.createdAt
  if (now.getTime() - new Date(from).getTime() >= reviewAfterMs()) {
    return sendToReview(deps, load, reason)
  }
  return { load, go: false }
}

const defined = (fields: Record<string, unknown>): Record<string, unknown> =>
  Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined))

// ---------- PENDING_DEBIT ----------

const recordDebit = async (
  deps: AdvanceDeps,
  load: CardLoad,
  outcome: PayOutcome,
  now: Date,
): Promise<StepResult> => {
  const paymentHash = load.debit?.paymentHash
  if (outcome.kind === "succeeded") {
    const done = await recordAfterMoney(
      deps,
      load,
      "debit",
      "succeeded",
      defined({
        "state": "DEBITED",
        "debit.payOutcome": "succeeded",
        "debit.transactionId": outcome.transactionId,
        "debit.at": now,
      }),
      { paymentHash, transactionId: outcome.transactionId },
    )
    return { load: done, go: goOn(done) && done.state === "DEBITED" }
  }
  if (outcome.kind === "failed") {
    const done = await recordAfterMoney(
      deps,
      load,
      "debit",
      "failed",
      { "state": "FAILED", "debit.payOutcome": "failed", "failureCode": "DEBIT_FAILED" },
      { paymentHash },
    )
    return { load: done, go: false }
  }
  const check =
    paymentHash === undefined
      ? "unknown"
      : await checkInvoice({ paymentHash: paymentHash as PaymentHash }, deps.cash)
  if (check === "settled") {
    const done = await recordAfterMoney(
      deps,
      load,
      "debit",
      "settled",
      { "state": "DEBITED", "debit.payOutcome": "succeeded", "debit.at": now },
      { paymentHash },
    )
    return { load: done, go: goOn(done) && done.state === "DEBITED" }
  }
  const done = await recordAfterMoney(
    deps,
    load,
    "debit",
    "unknown",
    { "state": "PENDING_DEBIT", "debit.payOutcome": "unknown" },
    { paymentHash },
  )
  return { load: done, go: false }
}

// The request's debit: mint, save the hash, write the pay attempt, pay. Only the request
// holds the bolt11, so only it may pay.
const debitStep = async (
  deps: AdvanceDeps,
  load: CardLoad,
  now: Date,
): Promise<StepResult> => {
  const minted = await mintDebitInvoice(load, deps.cash)
  if (minted instanceof Error) {
    const failed = await moveOrStay(
      deps,
      load,
      { state: "FAILED", failureCode: "DEBIT_MINT_FAILED" },
      { errorName: minted.name },
    )
    return { load: failed ?? load, go: false }
  }
  const saved = await moveOrStay(deps, load, {
    "state": "PENDING_DEBIT",
    "debit.paymentHash": minted.paymentHash,
    "debit.expiresAt": minted.expiresAt,
  })
  if (saved === undefined) return { load, go: false }
  if (lockLost(deps, saved, "debit")) return { load: saved, go: false }
  const attempted = await moveOrStay(
    deps,
    saved,
    { "state": "PENDING_DEBIT", "debit.payAttemptedAt": now },
    { paymentHash: minted.paymentHash },
  )
  if (attempted === undefined) return { load: saved, go: false }
  const outcome = await payDebit({ load: attempted, bolt11: minted.bolt11 }, deps.cash)
  return recordDebit(deps, attempted, outcome, deps.now())
}

const pendingDebitReconcile = async (
  deps: AdvanceDeps,
  load: CardLoad,
  now: Date,
): Promise<StepResult> => {
  const debit = load.debit ?? {}
  if (debit.payOutcome === "failed") {
    const moved = await moveOrStay(deps, load, {
      state: "FAILED",
      failureCode: "DEBIT_FAILED",
    })
    return { load: moved ?? load, go: false }
  }
  // Proven: the bolt11 lived only in the memory of the request that never paid it.
  if (debit.payAttemptedAt === undefined || debit.payAttemptedAt === null) {
    const moved = await moveOrStay(deps, load, {
      state: "FAILED",
      failureCode: "DEBIT_NEVER_PAID",
    })
    return { load: moved ?? load, go: false }
  }
  const check =
    debit.payOutcome === "succeeded"
      ? "settled"
      : debit.paymentHash === undefined
        ? "unknown"
        : await checkInvoice({ paymentHash: debit.paymentHash as PaymentHash }, deps.cash)
  if (check === "settled") {
    const moved = await moveOrStay(
      deps,
      load,
      { "state": "DEBITED", "debit.payOutcome": "succeeded", "debit.at": now },
      { paymentHash: debit.paymentHash },
    )
    return { load: moved ?? load, go: moved !== undefined }
  }
  return waitOrReview(deps, load, debit.payAttemptedAt, now, "debit-unknown")
}

// ---------- DEBITED and CREDITING ----------

const railRefusedEvent = (
  deps: AdvanceDeps,
  load: CardLoad,
  rail: CardFundingRail,
  outcome: RailOutcome,
): void => {
  if (outcome.kind !== "rejected") return
  if (outcome.status !== 401 && outcome.status !== 403) return
  raiseCardLoadEvent(deps, load, {
    phase: "rail-refused",
    status: "failed",
    step: "credit",
    code: `HTTP_${outcome.status}`,
    meta: { rail: rail.name },
  })
}

const sendCredit = async (
  deps: AdvanceDeps,
  load: CardLoad,
  rail: CardFundingRail,
): Promise<StepResult> => {
  const args = {
    loadId: load.loadId,
    key: load.credit?.key ?? creditKeyOf(load.loadId),
    dollarAccountId: load.dollarAccountId as string,
    amountCents: load.amountCents,
  }
  let outcome: RailOutcome
  try {
    outcome = await rail.credit(args)
  } catch {
    outcome = { kind: "unknown", code: "ERROR" }
  }
  const extra = {
    rail: rail.name,
    code: outcome.kind === "credited" ? undefined : outcome.code,
    attempts: load.credit?.attempts,
  }
  if (outcome.kind === "credited") {
    const done = await recordAfterMoney(
      deps,
      load,
      "credit",
      "credited",
      defined({ "state": "CREDITED", "credit.reference": outcome.reference }),
      extra,
    )
    return { load: done, go: false }
  }
  if (outcome.kind === "rejected") {
    railRefusedEvent(deps, load, rail, outcome)
    const done = await recordAfterMoney(
      deps,
      load,
      "credit",
      "rejected",
      {
        "state": "REFUNDING",
        "credit.code": outcome.code,
        "failureCode": "CREDIT_REJECTED",
      },
      extra,
    )
    return { load: done, go: goOn(done) && done.state === "REFUNDING" }
  }
  const done = await recordAfterMoney(
    deps,
    load,
    "credit",
    "unknown",
    { "state": "CREDITING", "credit.code": outcome.code },
    extra,
  )
  return { load: done, go: false }
}

const debitedStep = async (
  deps: AdvanceDeps,
  load: CardLoad,
  now: Date,
): Promise<StepResult> => {
  const rail = deps.rail()
  const dollarAccountId = load.dollarAccountId
  // Nothing was sent to the card: the dollars go back.
  if (
    rail === undefined ||
    typeof dollarAccountId !== "string" ||
    dollarAccountId === ""
  ) {
    const code = rail === undefined ? "NO_RAIL" : "NO_DOLLAR_ACCOUNT"
    const moved = await moveOrStay(
      deps,
      load,
      { state: "REFUNDING", failureCode: code },
      { code },
    )
    return { load: moved ?? load, go: moved !== undefined }
  }
  const credit = load.credit ?? {}
  // The credit attempt is written before the credit; a lost write means no credit.
  if (lockLost(deps, load, "credit")) return { load, go: false }
  const sending = await moveOrStay(
    deps,
    load,
    {
      "state": "CREDITING",
      "credit.key": credit.key ?? creditKeyOf(load.loadId),
      "credit.attempts": (credit.attempts ?? 0) + 1,
      "credit.firstAttemptAt": credit.firstAttemptAt ?? now,
      "credit.lastAttemptAt": now,
    },
    { rail: rail.name, attempts: (credit.attempts ?? 0) + 1 },
  )
  if (sending === undefined) return { load, go: false }
  return sendCredit(deps, sending, rail)
}

const creditingReconcile = async (
  deps: AdvanceDeps,
  load: CardLoad,
  now: Date,
): Promise<StepResult> => {
  const rail = deps.rail()
  const credit = load.credit ?? {}
  const firstAt = credit.firstAttemptAt ?? load.createdAt
  if (rail !== undefined && typeof load.dollarAccountId === "string") {
    let outcome: RailOutcome
    try {
      outcome = await rail.check({
        loadId: load.loadId,
        key: credit.key ?? creditKeyOf(load.loadId),
        dollarAccountId: load.dollarAccountId,
        amountCents: load.amountCents,
        since: new Date(firstAt),
      })
    } catch {
      outcome = { kind: "unknown", code: "ERROR" }
    }
    if (outcome.kind === "credited") {
      const moved = await moveOrStay(
        deps,
        load,
        defined({ "state": "CREDITED", "credit.reference": outcome.reference }),
        { rail: rail.name, outcome: "credited" },
      )
      return { load: moved ?? load, go: false }
    }
    if (outcome.kind === "rejected") {
      railRefusedEvent(deps, load, rail, outcome)
      const moved = await moveOrStay(
        deps,
        load,
        {
          "state": "REFUNDING",
          "credit.code": outcome.code,
          "failureCode": "CREDIT_REJECTED",
        },
        { rail: rail.name, outcome: "rejected", code: outcome.code },
      )
      return { load: moved ?? load, go: moved !== undefined }
    }
    const overdue = now.getTime() - new Date(firstAt).getTime() >= reviewAfterMs()
    // Only a rail that may repeat a credit with the same key is asked again.
    if (rail.repeatSafe && !overdue) {
      if (lockLost(deps, load, "credit")) return { load, go: false }
      const sending = await moveOrStay(
        deps,
        load,
        {
          "state": "CREDITING",
          "credit.attempts": (credit.attempts ?? 0) + 1,
          "credit.lastAttemptAt": now,
        },
        { rail: rail.name, attempts: (credit.attempts ?? 0) + 1 },
      )
      if (sending === undefined) return { load, go: false }
      return sendCredit(deps, sending, rail)
    }
  }
  // Never a refund after an unknown credit.
  return waitOrReview(deps, load, firstAt, now, "credit-unknown")
}

// ---------- REFUNDING ----------

const plainInvoices = (load: CardLoad): IGridCardLoadRefundInvoiceRecord[] =>
  (load.refund?.invoices ?? []).map(
    (invoice) =>
      defined({
        paymentHash: invoice.paymentHash,
        expiresAt: invoice.expiresAt,
        payAttemptedAt: invoice.payAttemptedAt,
        payOutcome: invoice.payOutcome,
      }) as IGridCardLoadRefundInvoiceRecord,
  )

const withInvoice = (
  invoices: IGridCardLoadRefundInvoiceRecord[],
  index: number,
  fields: Partial<IGridCardLoadRefundInvoiceRecord>,
): IGridCardLoadRefundInvoiceRecord[] =>
  invoices.map((invoice, i) => (i === index ? { ...invoice, ...fields } : invoice))

const refundedEvent = (deps: AdvanceDeps, before: CardLoad, after: CardLoad): void => {
  if (after.state !== "REFUNDED") return
  raiseCardLoadEvent(deps, before, {
    phase: "refunded",
    status: "success",
    step: "refund",
    code: before.failureCode,
  })
}

const recordRefund = async (
  deps: AdvanceDeps,
  load: CardLoad,
  index: number,
  outcome: PayOutcome,
  now: Date,
): Promise<StepResult> => {
  const invoices = plainInvoices(load)
  const paymentHash = invoices[index]?.paymentHash
  const settle = async (kind: string, transactionId?: string): Promise<StepResult> => {
    const done = await recordAfterMoney(
      deps,
      load,
      "refund",
      kind,
      defined({
        "state": "REFUNDED",
        "refund.invoices": withInvoice(invoices, index, { payOutcome: "succeeded" }),
        "refund.transactionId": transactionId,
        "refund.at": now,
      }),
      { paymentHash, transactionId },
    )
    // A late outcome on a load another actor already refunded is not a second refund.
    if (goOn(done)) refundedEvent(deps, load, done)
    return { load: done, go: false }
  }
  if (outcome.kind === "succeeded") return settle("succeeded", outcome.transactionId)
  if (outcome.kind === "failed") {
    const done = await recordAfterMoney(
      deps,
      load,
      "refund",
      "failed",
      {
        "state": "REFUNDING",
        "refund.invoices": withInvoice(invoices, index, { payOutcome: "failed" }),
      },
      { paymentHash },
    )
    raiseCardLoadEvent(deps, load, {
      phase: "refund-round-failed",
      status: "failed",
      step: "refund",
      code: "REFUND_FAILED",
      meta: { round: String(index + 1) },
    })
    // The next round waits for the reconciler, so a short refusal does not burn all three.
    return { load: done, go: false }
  }
  const check =
    paymentHash === undefined
      ? "unknown"
      : await checkInvoice({ paymentHash: paymentHash as PaymentHash }, deps.cash)
  if (check === "settled") return settle("settled")
  const done = await recordAfterMoney(
    deps,
    load,
    "refund",
    "unknown",
    {
      "state": "REFUNDING",
      "refund.invoices": withInvoice(invoices, index, { payOutcome: "unknown" }),
    },
    { paymentHash },
  )
  return { load: done, go: false }
}

// One refund round: mint on the user's wallet, push the invoice, write its pay attempt,
// pay from the Flash wallet.
const refundRound = async (
  deps: AdvanceDeps,
  load: CardLoad,
  now: Date,
): Promise<StepResult> => {
  const minted = await mintRefundInvoice(load, deps.cash)
  if (minted instanceof Error) {
    cardLoadLogger().warn(
      { loadId: load.loadId, state: load.state, errorName: minted.name },
      "card load refund invoice not minted",
    )
    return { load, go: false }
  }
  const invoices = plainInvoices(load)
  const index = invoices.length
  const pushed = await moveOrStay(
    deps,
    load,
    {
      "state": "REFUNDING",
      "refund.invoices": [
        ...invoices,
        { paymentHash: minted.paymentHash, expiresAt: minted.expiresAt },
      ],
    },
    { paymentHash: minted.paymentHash },
  )
  if (pushed === undefined) return { load, go: false }
  if (lockLost(deps, pushed, "refund")) return { load: pushed, go: false }
  const attempted = await moveOrStay(
    deps,
    pushed,
    {
      "state": "REFUNDING",
      "refund.invoices": withInvoice(plainInvoices(pushed), index, {
        payAttemptedAt: now,
      }),
    },
    { paymentHash: minted.paymentHash },
  )
  if (attempted === undefined) return { load: pushed, go: false }
  const outcome = await payRefund({ load: attempted, bolt11: minted.bolt11 }, deps.cash)
  return recordRefund(deps, attempted, index, outcome, deps.now())
}

const failedRounds = (load: CardLoad): number =>
  plainInvoices(load).filter(
    (invoice) => invoice.payAttemptedAt !== undefined && invoice.payOutcome === "failed",
  ).length

export const refundingStep = async (
  deps: AdvanceDeps,
  load: CardLoad,
  now: Date,
  { extraRound = false }: { extraRound?: boolean } = {},
): Promise<StepResult> => {
  const invoices = plainInvoices(load)
  const index = invoices.length - 1
  const newest = invoices[index]
  if (newest !== undefined && newest.payAttemptedAt !== undefined) {
    const known: GridCardLoadPayOutcome | undefined = newest.payOutcome
    if (known === "succeeded")
      return recordRefund(deps, load, index, { kind: "succeeded" }, now)
    if (known !== "failed") {
      // Pay attempted, outcome unknown: settled by hash is REFUNDED; anything else waits.
      // Never a second invoice after an unknown.
      const check =
        newest.paymentHash === undefined
          ? "unknown"
          : await checkInvoice(
              { paymentHash: newest.paymentHash as PaymentHash },
              deps.cash,
            )
      if (check === "settled") {
        return recordRefund(deps, load, index, { kind: "succeeded" }, now)
      }
      return waitOrReview(deps, load, newest.payAttemptedAt, now, "refund-unknown")
    }
  }
  // No invoice yet, the newest never pay-attempted (no one can pay it), or the newest
  // definitely failed: a fresh invoice, within the round limit.
  if (!extraRound && failedRounds(load) >= MAX_REFUND_ROUNDS) {
    return sendToReview(deps, load, "refund-rounds")
  }
  return refundRound(deps, load, now)
}

// ---------- the driver ----------

export const stepCardLoad = (
  deps: AdvanceDeps,
  load: CardLoad,
  mode: StepMode,
  now: Date,
): Promise<StepResult> | StepResult => {
  switch (load.state) {
    case "PENDING_DEBIT":
      if (
        mode === "request" &&
        load.debit?.paymentHash === undefined &&
        load.debit?.payAttemptedAt === undefined
      ) {
        return debitStep(deps, load, now)
      }
      return pendingDebitReconcile(deps, load, now)
    case "DEBITED":
      return debitedStep(deps, load, now)
    case "CREDITING":
      // The request has just sent its credit; only the reconciler asks again.
      return mode === "request"
        ? { load, go: false }
        : creditingReconcile(deps, load, now)
    case "REFUNDING":
      return refundingStep(deps, load, now)
    default:
      return { load, go: false }
  }
}

export const driveCardLoad = async (
  deps: AdvanceDeps,
  load: CardLoad,
  mode: StepMode,
  now?: Date,
): Promise<CardLoad> => {
  let current = load
  for (let i = 0; i < MAX_STEPS; i += 1) {
    const { load: next, go } = await stepCardLoad(deps, current, mode, now ?? deps.now())
    current = next
    if (!go || !current.open || current.state === "NEEDS_REVIEW") break
  }
  return current
}
