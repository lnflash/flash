import { GridConfig } from "@config"
import { gridApi, gridSandboxTools } from "@services/grid"
import {
  GridApiError,
  GridNotReadyError,
  GridTimeoutError,
  GridUnavailableError,
} from "@services/grid/errors"
import {
  GridCard,
  GridCardStatus,
  GridCardTransaction,
  GridKycStatus,
} from "@services/grid/types"
import { updateCardholderKyc } from "@services/mongoose/grid-cardholders"
import { applyCardUpdate, findLiveCardByAccountId } from "@services/mongoose/grid-cards"
import {
  findLatestCardLoad,
  findOpenCardLoad,
  listCardLoads,
  sumCardLoadsSince,
} from "@services/mongoose/grid-card-loads"
import {
  IGridCardholderRecord,
  IGridCardLoadRecord,
  IGridCardRecord,
} from "@services/mongoose/schema"

import {
  dollarAccountIdOf,
  findUsdAccount,
  hasCardId,
  loadCardholder,
  virtualCardLogger,
} from "./common"
import { isPermanentRefusal, recoverPendingIssue } from "./issue-card"
import { CashLegDeps, defaultCashLegDeps, prepareCash } from "./load/cash-leg"
import {
  loadGate,
  loadStatusOf,
  startOfLoadDay,
  VirtualCardLoadStatus,
} from "./load/gate"
import { VirtualCardCurrentTerms, currentTerms } from "./terms"
import { displayMerchant } from "./test-merchants"

export type VirtualCardStep =
  | "OFF"
  | "NOT_STARTED"
  | "IDENTITY_NEEDED"
  | "IDENTITY_PENDING"
  | "IDENTITY_REJECTED"
  | "READY"
  | "ISSUING"
  | "ACTIVE"
  | "FROZEN"
  | "CLOSED"

export type VirtualCardStatus = "PROCESSING" | "ACTIVE" | "FROZEN" | "CLOSED"
export type VirtualCardPurchaseStatus =
  | "PENDING"
  | "SETTLED"
  | "DECLINED"
  | "VOIDED"
  | "FAILED"
export type VirtualCardDeclineReason =
  | "CARD_FROZEN"
  | "NOT_ENOUGH_MONEY"
  | "BLOCKED"
  | "OTHER"

export type VirtualCardView = {
  id: string
  status: VirtualCardStatus
  last4?: string
  expMonth?: number
  expYear?: number
  brand: string
}

export type VirtualCardBalance = {
  availableCents: number
  pendingCents: number
  currency: string
}

export type VirtualCardPurchase = {
  id: string
  merchant: string
  amountCents: number
  currency: string
  isCredit: boolean
  status: VirtualCardPurchaseStatus
  declineReason?: VirtualCardDeclineReason
  createdAt: Date
}

export type VirtualCardTermsView = {
  version: string
  documents: { kind: VirtualCardCurrentTerms["documents"][number]["kind"]; url: string }[]
}

export type VirtualCardLoadLimits = {
  enabled: true
  minCents: number
  maxCents: number
  leftTodayCents: number
  cashCents?: number
}

export type VirtualCardLoad = {
  id: string
  amountCents: number
  status: VirtualCardLoadStatus
  createdAt: Date
}

export type VirtualCardState = {
  step: VirtualCardStep
  card?: VirtualCardView
  balance?: VirtualCardBalance
  purchases: VirtualCardPurchase[]
  terms?: VirtualCardTermsView
  testTools: boolean
  // Present only while the card is ACTIVE or FROZEN and the load gate passes.
  loadLimits?: VirtualCardLoadLimits
  lastLoad?: VirtualCardLoad
  loads?: VirtualCardLoad[]
}

const PURCHASE_LIMIT = 10

// PLAN section 2 step 3.
export const stepForKyc = (kycStatus: string): VirtualCardStep => {
  switch (kycStatus as GridKycStatus) {
    case "APPROVED":
      return "READY"
    case "UNVERIFIED":
      return "IDENTITY_NEEDED"
    case "PENDING":
    case "HOLD":
      return "IDENTITY_PENDING"
    case "REJECTED":
      return "IDENTITY_REJECTED"
    default:
      return "IDENTITY_PENDING"
  }
}

// PLAN section 2 step 4. Our own PENDING reservation and the provider's not-yet-usable
// statuses are ISSUING with status PROCESSING.
export const cardStepAndStatus = (
  status: GridCardStatus | string,
): { step: VirtualCardStep; status: VirtualCardStatus } => {
  switch (status) {
    case "ACTIVE":
      return { step: "ACTIVE", status: "ACTIVE" }
    case "FROZEN":
      return { step: "FROZEN", status: "FROZEN" }
    case "CLOSED":
      return { step: "CLOSED", status: "CLOSED" }
    default:
      return { step: "ISSUING", status: "PROCESSING" }
  }
}

export const declineReasonFor = (
  reason: string | undefined,
): VirtualCardDeclineReason => {
  switch (reason) {
    case "CARD_NOT_ACTIVE":
      return "CARD_FROZEN"
    case "INSUFFICIENT_FUNDS":
      return "NOT_ENOUGH_MONEY"
    case "BLOCKED":
      return "BLOCKED"
    default:
      return "OTHER"
  }
}

const purchaseStatusFor = (status: string): VirtualCardPurchaseStatus => {
  switch (status) {
    case "AUTHORIZED":
    case "PARTIALLY_SETTLED":
      return "PENDING"
    case "SETTLED":
      return "SETTLED"
    case "DECLINED":
      return "DECLINED"
    case "VOIDED":
      return "VOIDED"
    default:
      return "FAILED"
  }
}

export const toPurchase = (tx: GridCardTransaction): VirtualCardPurchase => {
  const status = purchaseStatusFor(tx.status)
  const purchase: VirtualCardPurchase = {
    id: tx.id,
    merchant: displayMerchant(tx.merchant.descriptor),
    amountCents: tx.authorizedAmount.amount,
    currency: tx.authorizedAmount.currency.code,
    isCredit: tx.direction === "CREDIT",
    status,
    createdAt: new Date(tx.createdAt),
  }
  if (status === "DECLINED")
    purchase.declineReason = declineReasonFor(tx.cardDeclinedReason)
  return purchase
}

type CardFacts = {
  id: string
  status: string
  last4?: string
  expMonth?: number
  expYear?: number
  brand?: string
}

const toCardView = (status: VirtualCardStatus, source: CardFacts): VirtualCardView => {
  const view: VirtualCardView = { id: source.id, status, brand: source.brand ?? "VISA" }
  if (source.last4 !== undefined) view.last4 = source.last4
  if (source.expMonth !== undefined) view.expMonth = source.expMonth
  if (source.expYear !== undefined) view.expYear = source.expYear
  return view
}

const testTools = () => gridSandboxTools() !== undefined

const offState = (): VirtualCardState => ({
  step: "OFF",
  purchases: [],
  testTools: false,
})

const readKyc = async (cardholder: IGridCardholderRecord): Promise<string | Error> => {
  if (cardholder.kycStatus === "APPROVED") return cardholder.kycStatus
  // While not APPROVED, every open re-reads the provider and stores what it says now.
  const customer = await gridApi().getCustomer(cardholder.customerId)
  if (customer instanceof Error) return cardholder.kycStatus
  if (customer.kycStatus !== cardholder.kycStatus) {
    const stored = await updateCardholderKyc(cardholder.customerId, customer.kycStatus)
    if (stored instanceof Error) return stored
  }
  return customer.kycStatus
}

const readBalance = async (
  cardholder: IGridCardholderRecord,
): Promise<VirtualCardBalance | undefined> => {
  const page = await gridApi().listInternalAccounts({ customerId: cardholder.customerId })
  if (page instanceof Error) return undefined
  const usd = findUsdAccount(page)
  if (usd === undefined) return undefined
  return {
    availableCents: usd.balance.amount,
    pendingCents: Math.max(usd.totalBalance.amount - usd.balance.amount, 0),
    currency: usd.balance.currency.code,
  }
}

const readPurchases = async (cardId: string): Promise<VirtualCardPurchase[]> => {
  const page = await gridApi().listCardTransactions({ cardId, limit: PURCHASE_LIMIT })
  if (page instanceof Error) return []
  return page.data.map(toPurchase)
}

// The card as the provider has it now, written back (newer `updatedAt` only). `knownCard` is
// the card a write just returned (issue, freeze): it is used as is, with no further card read.
// `row` may be a Mongoose document: its fields are prototype getters, so read them by
// name and never spread it (a spread keeps none of them).
const rowFacts = (cardId: string, row: IGridCardRecord): CardFacts => {
  const facts: CardFacts = { id: cardId, status: row.status }
  if (row.last4 !== undefined && row.last4 !== null) facts.last4 = row.last4
  if (row.expMonth !== undefined && row.expMonth !== null) facts.expMonth = row.expMonth
  if (row.expYear !== undefined && row.expYear !== null) facts.expYear = row.expYear
  return facts
}

// A read failure shows the stored row rather than failing the whole state.
const readCard = async (
  cardId: string,
  row: IGridCardRecord,
  knownCard: GridCard | undefined,
): Promise<CardFacts> => {
  const card = knownCard ?? (await gridApi().getCard(cardId))
  if (card instanceof Error) return rowFacts(cardId, row)
  await applyCardUpdate(card.id, card)
  return {
    id: card.id,
    status: card.status,
    last4: card.last4,
    expMonth: card.expMonth,
    expYear: card.expYear,
    brand: card.brand,
  }
}

// How long after the cardholder row is saved a missing dollar account still counts as the
// provider's short delay.
export const DOLLAR_ACCOUNT_WAIT_MS = 10 * 60 * 1000

const isDollarAccountWait = (error: Error): boolean =>
  error instanceof GridNotReadyError ||
  error instanceof GridTimeoutError ||
  error instanceof GridUnavailableError

// createdAt is required on the row and set on every create, so it is always usable; a row
// that somehow lacks a valid one keeps the wait rather than failing a cardholder at once.
const dollarAccountOutcome = (
  error: Error,
  cardholder: IGridCardholderRecord,
): "dollar-account-pending" | "dollar-account-missing" | "dollar-account-failed" => {
  if (!isDollarAccountWait(error)) return "dollar-account-failed"
  const created = new Date(cardholder.createdAt).getTime()
  if (Number.isFinite(created) && Date.now() - created > DOLLAR_ACCOUNT_WAIT_MS) {
    return "dollar-account-missing"
  }
  return "dollar-account-pending"
}

// The card load reads the state needs. The real ones are the repository functions; a spec
// injects the in-memory store. They are resolved only once the load gate passes.
export type CardLoadReads = {
  sumSince: (args: { accountId: string; since: Date }) => Promise<number | Error>
  findOpen: (accountId: string) => Promise<IGridCardLoadRecord | Error>
  findLatest: (args: {
    accountId: string
    since: Date
  }) => Promise<IGridCardLoadRecord | Error>
  list: (args: {
    accountId: string
    limit: number
  }) => Promise<IGridCardLoadRecord[] | Error>
}

const cardLoadReads: CardLoadReads = {
  sumSince: sumCardLoadsSince,
  findOpen: findOpenCardLoad,
  findLatest: findLatestCardLoad,
  list: listCardLoads,
}

const LAST_LOAD_WINDOW_MS = 10 * 60 * 1000
const LOAD_HISTORY_LIMIT = 20

const toVirtualCardLoad = (row: IGridCardLoadRecord): VirtualCardLoad => ({
  id: row.loadId,
  amountCents: row.amountCents,
  status: loadStatusOf(row.state),
  createdAt: new Date(row.createdAt),
})

const readLoadFields = async (
  account: Account,
  deps: { cashLeg: CashLegDeps; reads: CardLoadReads; now: Date },
): Promise<{
  loadLimits: VirtualCardLoadLimits
  lastLoad?: VirtualCardLoad
  loads: VirtualCardLoad[]
}> => {
  const { cashLeg, reads, now } = deps
  const [spent, cash, open, listed] = await Promise.all([
    reads.sumSince({ accountId: account.id, since: startOfLoadDay(now) }),
    // A thrown Cash read is an Error here, so only the balance is lost, not the state.
    prepareCash({ accountId: account.id }, cashLeg).catch((err: unknown) => {
      virtualCardLogger.warn(
        { accountId: account.id, errName: err instanceof Error ? err.name : "unknown" },
        "card cash balance not readable",
      )
      return new Error("Cash not readable")
    }),
    reads.findOpen(account.id),
    reads.list({ accountId: account.id, limit: LOAD_HISTORY_LIMIT }),
  ])

  const config = GridConfig.load
  const loadLimits: VirtualCardLoadLimits = {
    enabled: true,
    minCents: config.minCents,
    maxCents: config.maxCents,
    leftTodayCents: Math.max(0, config.dailyCents - (spent instanceof Error ? 0 : spent)),
  }
  // A Cash read that fails only leaves the balance out: the state still answers.
  if (!(cash instanceof Error)) loadLimits.cashCents = cash.cashCents

  let last: IGridCardLoadRecord | undefined = open instanceof Error ? undefined : open
  if (last === undefined) {
    const latest = await reads.findLatest({
      accountId: account.id,
      since: new Date(now.getTime() - LAST_LOAD_WINDOW_MS),
    })
    if (!(latest instanceof Error)) last = latest
  }

  const fields: {
    loadLimits: VirtualCardLoadLimits
    lastLoad?: VirtualCardLoad
    loads: VirtualCardLoad[]
  } = {
    loadLimits,
    loads: listed instanceof Error ? [] : listed.map(toVirtualCardLoad),
  }
  if (last !== undefined) fields.lastLoad = toVirtualCardLoad(last)
  return fields
}

export const buildVirtualCardState = async (
  account: Account,
  options: {
    knownCard?: GridCard
    cashLeg?: CashLegDeps
    loads?: CardLoadReads
    now?: () => Date
  } = {},
): Promise<VirtualCardState | Error> => {
  const cardholder = await loadCardholder(account.id)
  if (cardholder instanceof Error) return cardholder

  if (cardholder === undefined) {
    const terms = await currentTerms(gridApi())
    if (terms instanceof Error) return terms
    return {
      step: "NOT_STARTED",
      purchases: [],
      terms: {
        version: terms.version,
        documents: terms.documents.map(({ kind, url }) => ({ kind, url })),
      },
      testTools: testTools(),
      loads: [],
    }
  }

  const kycStatus = await readKyc(cardholder)
  if (kycStatus instanceof Error) return kycStatus
  if (kycStatus !== "APPROVED") {
    return {
      step: stepForKyc(kycStatus),
      purchases: [],
      testTools: testTools(),
      loads: [],
    }
  }

  const row = await findLiveCardByAccountId(account.id)
  if (row instanceof Error) return row
  if (row === undefined) {
    // A card needs the dollar account, which the provider adds a moment after the customer.
    // While it is not there yet (or the provider is slow or down) this is a short wait; the
    // next read tries again. Any other fault is returned as the rest of this read does, and
    // a wait past DOLLAR_ACCOUNT_WAIT_MS from the row's creation ends in an error.
    const funding = await dollarAccountIdOf(cardholder)
    if (funding instanceof Error) {
      const outcome = dollarAccountOutcome(funding, cardholder)
      const log = {
        accountId: account.id,
        outcome,
        errorName: funding.name,
        status: funding instanceof GridApiError ? funding.status : undefined,
      }
      if (outcome === "dollar-account-missing") {
        // Past the provider's usual delay: an error, so it reaches the alerts.
        virtualCardLogger.error(log, "virtual card")
        return new GridUnavailableError("The dollar account is still missing")
      }
      virtualCardLogger.warn(log, "virtual card")
      if (outcome === "dollar-account-failed") return funding
      return {
        step: "IDENTITY_PENDING",
        purchases: [],
        testTools: testTools(),
        loads: [],
      }
    }
    return { step: "READY", purchases: [], testTools: testTools(), loads: [] }
  }

  let knownCard = options.knownCard
  if (!hasCardId(row)) {
    // Our reservation with no card from the provider: an issue call timed out or died
    // before attach. Repair it now with the stored key (the same steps as issue, under the
    // same lock). A busy lock or a passing fault stays ISSUING and the next read tries
    // again; a refusal that will not change shows READY, so the user can tap issue and see
    // why.
    const recovered = await recoverPendingIssue({ accountId: account.id })
    if (recovered === undefined || recovered instanceof Error) {
      const step =
        recovered instanceof Error && isPermanentRefusal(recovered) ? "READY" : "ISSUING"
      return { step, purchases: [], testTools: testTools(), loads: [] }
    }
    knownCard = recovered
  }

  const card = await readCard(knownCard?.id ?? (row.cardId as string), row, knownCard)
  const { step, status } = cardStepAndStatus(card.status)
  const [balance, purchases] = await Promise.all([
    readBalance(cardholder),
    readPurchases(card.id),
  ])
  const state: VirtualCardState = {
    step,
    card: toCardView(status, card),
    purchases,
    testTools: testTools(),
    loads: [],
  }
  if (balance !== undefined) state.balance = balance
  if ((step === "ACTIVE" || step === "FROZEN") && loadGate(account) === true) {
    // Built past the gate, so a refused account reads no real dependency.
    const cashLeg = options.cashLeg ?? defaultCashLegDeps()
    const reads = options.loads ?? cardLoadReads
    const now = (options.now ?? (() => new Date()))()
    // A thrown load read leaves the load fields out; the card state still answers.
    const fields = await readLoadFields(account, { cashLeg, reads, now }).catch(
      (err: unknown) => {
        virtualCardLogger.warn(
          { accountId: account.id, errName: err instanceof Error ? err.name : "unknown" },
          "card load fields not readable",
        )
        return undefined
      },
    )
    if (fields !== undefined) {
      state.loadLimits = fields.loadLimits
      if (fields.lastLoad !== undefined) state.lastLoad = fields.lastLoad
      state.loads = fields.loads
    }
  }
  return state
}

export const getVirtualCardState = async (
  account: Account,
): Promise<VirtualCardState | Error> => {
  // OFF is a state, not an error, so the query always answers.
  if (GridConfig.enabled !== true) return offState()
  return buildVirtualCardState(account)
}
