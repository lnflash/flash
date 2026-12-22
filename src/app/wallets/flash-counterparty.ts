import { AccountStatus } from "@domain/accounts"
import { InternalTransferOrigin } from "@domain/payment-splits"

import { RedisCacheService } from "@services/cache"
import Ibex from "@services/ibex/client"
import { IbexError } from "@services/ibex/errors"
import { baseLogger } from "@services/logger"
import { AccountsRepository, WalletsRepository } from "@services/mongoose"
import {
  InternalTransferInvoiceRecord,
  listInternalTransferInvoices,
} from "@services/mongoose/internal-transfer-invoices"
import {
  VerifiedFlashTransferRecord,
  VerifiedFlashTransferSource,
  findVerifiedFlashTransfer,
  recordVerifiedFlashTransfer,
} from "@services/mongoose/verified-flash-transfers"

/**
 * flashCounterpartyUsername: names the other Flash user on a Lightning row in
 * the signed-in account's own history, only when the link is proven.
 *
 * IBEX list rows carry no payment hash, so each row is re-read from IBEX
 * (`getTransactionDetails`) to get it. The hash is then joined to records
 * Flash wrote itself, never to memo, amount, time or a client-supplied id:
 *
 * - SEND row (type 2) on wallet W, paid hash H: the intraledger marker
 *   (origin "intraledger", sender W) for H names the wallet Flash minted H's
 *   invoice on. W's own IBEX send row, reported SUCCEEDED, proves W paid it,
 *   so the payee is known. A row that has not completed names nobody.
 * - Other SEND rows: IBEX's invoice-by-hash reply links to the credit's
 *   transaction id. Check the exact signed invoice and hash on the payer's
 *   settled debit, the invoice and the settled credit before using its wallet.
 * - RECEIVE row (type 1) on wallet W, invoice hash H: the intraledger marker
 *   (recipient W) names the intended payer S, but it is written BEFORE the
 *   payment, so it alone does not prove S paid. The payer is accepted only
 *   when (a) every marker for H names S and no other wallet, and (b) S's own
 *   IBEX history holds a SUCCEEDED send row whose payment hash is H. Time and
 *   currency only choose which of S's rows to open (at most MAX_PAIR_CANDIDATES out of
 *   one PAIR_SCAN_LIMIT page); the hash decides.
 * - RECEIVE row paid by a Flash user's bolt11 payment (ln-send): the payer
 *   marks the hash before paying (origin "ln-send", sender S, no recipient).
 *   Marked whether or not the payee is a Flash wallet, so it is again only
 *   intent. S is accepted only when that marker is the ONLY marker for H and
 *   S's own history holds a SUCCEEDED send row whose payment hash is H (the
 *   same proof as above) AND whose payment.bolt11 is exactly the viewer's
 *   invoice.bolt11, so a self-minted invoice reusing a learned preimage does
 *   not qualify. Such a pair is only cached, never stored as
 *   VerifiedFlashTransfer. LNURL markers are written after the fact from
 *   IBEX's reply and are not used to name a payer.
 * - A proven pair is stored in VerifiedFlashTransfer (no TTL), as is every
 *   successful intraledger send, so the link survives the marker's 30-day TTL.
 *
 * Bounded cost: at most MAX_PROVIDER_CALLS_PER_REQUEST IBEX calls per GraphQL
 * request, MAX_CONCURRENT_PROVIDER_CALLS of them in flight at once, each row
 * capped at LOOKUP_TIMEOUT_MS (a slow lookup returns null and finishes in the
 * background to warm the cache; history does not wait for IBEX at all, see
 * `waitForProvider`), and every definitive verdict cached per
 * (wallet, IBEX transaction id).
 */

export const MAX_PROVIDER_CALLS_PER_REQUEST = 24
export const PAIR_SCAN_LIMIT = 50
export const MAX_PAIR_CANDIDATES = 2
export const PAIR_WINDOW_MS = 10 * 60 * 1000
export const LOOKUP_TIMEOUT_MS = 2_500
export const MAX_CONCURRENT_PROVIDER_CALLS = 4

const VERDICT_TTL_SECS = (30 * 24 * 60 * 60) as Seconds
const MISSING_ISSUED_INVOICE_TTL_SECS = (5 * 60) as Seconds
const UNPAIRED_TTL_SECS = (24 * 60 * 60) as Seconds
const LEGACY_CACHE_PREFIX = "flash-counterparty:v1"
const CACHE_PREFIX = "flash-counterparty:v2"

const IBEX_LIGHTNING_RECEIVE = 1
const IBEX_LIGHTNING_SEND = 2
const PaymentHashRegex = /^[0-9a-f]{64}$/i
// A bech32 BOLT11 string: "ln" prefix, alphanumerics only, never trivially short.
const Bolt11Regex = /^ln[0-9a-z]{20,}$/i

// An "unpaired" receive also carries its hash, so a later view can pick up a
// VerifiedFlashTransfer the send path wrote after the verdict was cached.
type CachedVerdict = { counterpartyWalletId: string | null; paymentHash?: string }

type IbexStatus = { id?: number | null; name?: string | null } | null

type IbexDetails = {
  id?: string
  accountId?: string
  transactionTypeId?: number
  invoice?: {
    hash?: unknown
    bolt11?: unknown
    stateId?: number | null
    state?: IbexStatus
    settleDateUtc?: unknown
  } | null
  payment?: {
    hash?: unknown
    bolt11?: unknown
    statusId?: number | null
    status?: IbexStatus
    failureId?: unknown
    settleDateUtc?: unknown
  } | null
}

type IbexListRow = {
  id?: string
  accountId?: string
  createdAt?: string
  currencyId?: number
  transactionTypeId?: number
}

// The deployed provider returns transactionId in addition to the invoice
// fields in its generated client. Validate that field before following it.
type IssuedInvoice = NonNullable<IbexDetails["invoice"]> & { transactionId?: unknown }

export type FlashCounterpartyDeps = {
  invoiceFromHash: (hash: PaymentHash) => Promise<IssuedInvoice | null | Error>
  getTransactionDetails: (id: string) => Promise<IbexDetails | Error>
  getAccountTransactions: (args: {
    account_id: string
    limit: number
    page: number
    sort: string
  }) => Promise<IbexListRow[] | Error>
  listMarkers: (hash: string) => Promise<InternalTransferInvoiceRecord[] | Error>
  findVerified: (hash: string) => Promise<VerifiedFlashTransferRecord | undefined | Error>
  recordVerified: (
    record: VerifiedFlashTransferRecord & { source: VerifiedFlashTransferSource },
  ) => Promise<true | Error>
  listWalletIdsForAccount: (accountId: AccountId) => Promise<string[] | Error>
  findWallet: (walletId: WalletId) => Promise<Wallet | Error>
  findAccount: (accountId: AccountId) => Promise<Account | Error>
  cacheGet: (key: string) => Promise<CachedVerdict | undefined>
  cacheSet: (key: string, value: CachedVerdict, ttlSecs: Seconds) => Promise<void>
}

const defaultDeps = (): FlashCounterpartyDeps => ({
  invoiceFromHash: async (hash) => {
    const invoice = await Ibex.invoiceFromHash(hash)
    return invoice instanceof IbexError && invoice.httpCode === 404 ? null : invoice
  },
  getTransactionDetails: (id) =>
    Ibex.getTransactionDetails(id as IbexTransactionId) as Promise<IbexDetails | Error>,
  getAccountTransactions: (args) =>
    Ibex.getAccountTransactions(
      args as Parameters<typeof Ibex.getAccountTransactions>[0],
    ),
  listMarkers: listInternalTransferInvoices,
  findVerified: findVerifiedFlashTransfer,
  recordVerified: recordVerifiedFlashTransfer,
  listWalletIdsForAccount: async (accountId) => {
    const wallets = await WalletsRepository().listByAccountId(accountId)
    return wallets instanceof Error ? wallets : wallets.map((w) => w.id as string)
  },
  findWallet: (walletId) => WalletsRepository().findById(walletId),
  findAccount: (accountId) => AccountsRepository().findById(accountId),
  cacheGet: async (key) => {
    const value = await RedisCacheService().get<CachedVerdict>({ key })
    return value instanceof Error ? undefined : value
  },
  cacheSet: async (key, value, ttlSecs) => {
    await RedisCacheService().set<CachedVerdict>({ key, value, ttlSecs })
  },
})

type Lookup = {
  username: Promise<string | null>
  // Resolves when the row turns out to need IBEX: no verdict is cached for it.
  needsProvider: Promise<void>
}

type RequestState = {
  ownWalletIds?: Promise<Set<string> | Error>
  providerCallsLeft: number
  activeLookups: number
  waiting: Array<() => void>
  results: Map<string, Lookup>
}

// One state per GraphQL request, keyed by its context object.
const requestStates = new WeakMap<object, RequestState>()

const stateFor = (requestKey: object): RequestState => {
  let state = requestStates.get(requestKey)
  if (!state) {
    state = {
      providerCallsLeft: MAX_PROVIDER_CALLS_PER_REQUEST,
      activeLookups: 0,
      waiting: [],
      results: new Map(),
    }
    requestStates.set(requestKey, state)
  }
  return state
}

// Lookups in progress, by wallet and IBEX transaction id. They outlive the
// request that started them, so a client that asks again joins them.
const runningLookups = new Map<string, Promise<Verdict | Indeterminate>>()

class Indeterminate extends Error {}

/**
 * One IBEX call against the request's budget, at most
 * Budget spent or provider error: Indeterminate. Each active lookup makes
 * its calls sequentially under the shared request budget.
 */
const providerCall = async <T>(
  state: RequestState,
  call: () => Promise<T | Error>,
): Promise<T | Indeterminate> => {
  if (state.providerCallsLeft <= 0) return new Indeterminate("budget")
  state.providerCallsLeft -= 1
  try {
    const result = await call()
    return result instanceof Error ? new Indeterminate("provider") : result
  } catch {
    return new Indeterminate("provider")
  }
}

// The debit's hash is payment.hash, the credit's is invoice.hash (as observed
// on real IBEX detail replies); never the other leg's field.
const paidHashOf = (details: IbexDetails, direction: "receive" | "send") => {
  const hash = direction === "receive" ? details.invoice?.hash : details.payment?.hash
  return typeof hash === "string" && PaymentHashRegex.test(hash)
    ? hash.toLowerCase()
    : undefined
}

// Numeric detail statuses are the provider's settlement evidence. Unknown,
// conflicting, or failed states cannot establish who paid.
const confirmedStatus = (expected: number, ids: (number | null | undefined)[]) => {
  const known = ids.filter((id) => id != null && id !== 0)
  return known.length > 0 && known.every((id) => id === expected)
}

// The invoice string IBEX reports on a leg, only when it is a real BOLT11.
const bolt11Of = (leg: { bolt11?: unknown } | null | undefined): string | undefined =>
  typeof leg?.bolt11 === "string" && Bolt11Regex.test(leg.bolt11) ? leg.bolt11 : undefined

const paymentSucceeded = (payment: IbexDetails["payment"]): boolean =>
  !!payment &&
  (payment.failureId == null || payment.failureId === 0) &&
  confirmedStatus(2, [payment.statusId, payment.status?.id])

const invoiceSettled = (invoice: IbexDetails["invoice"]): boolean =>
  !!invoice && confirmedStatus(1, [invoice.stateId, invoice.state?.id])

const completed = (details: IbexDetails, direction: "receive" | "send"): boolean =>
  direction === "receive"
    ? invoiceSettled(details.invoice)
    : paymentSucceeded(details.payment)

const ibexTypeFor = (direction: "receive" | "send") =>
  direction === "receive" ? IBEX_LIGHTNING_RECEIVE : IBEX_LIGHTNING_SEND

/**
 * Proves wallet `payerWalletId` paid `hash` by finding its own IBEX send row
 * for that hash. Returns "paid", "unpaired" (looked and did not find it),
 * "mismatch" (the row for the hash paid a different invoice string than
 * `bolt11`, when one is required) or an Indeterminate error (provider failure
 * or budget spent).
 */
const payerSendRowHasHash = async ({
  deps,
  state,
  payerWalletId,
  hash,
  bolt11,
  lookup,
}: {
  deps: FlashCounterpartyDeps
  state: RequestState
  payerWalletId: string
  hash: string
  bolt11?: string
  lookup: FlashCounterpartyLookup
}): Promise<"paid" | "unpaired" | "mismatch" | Indeterminate> => {
  const rows = await providerCall(state, () =>
    deps.getAccountTransactions({
      account_id: payerWalletId,
      limit: PAIR_SCAN_LIMIT,
      page: 0,
      sort: "settledAt",
    }),
  )
  if (rows instanceof Indeterminate) return rows
  if (!Array.isArray(rows)) return new Indeterminate("payer list shape")

  const receivedAt = lookup.createdAt.getTime()
  const candidates = rows
    .filter(
      (row) =>
        row.transactionTypeId === IBEX_LIGHTNING_SEND &&
        row.accountId === payerWalletId &&
        row.currencyId === lookup.currencyId &&
        typeof row.id === "string" &&
        typeof row.createdAt === "string",
    )
    .map((row) => ({
      id: row.id as string,
      distance: Math.abs(new Date(row.createdAt as string).getTime() - receivedAt),
    }))
    .filter((row) => Number.isFinite(row.distance) && row.distance <= PAIR_WINDOW_MS)
    .sort((a, b) => a.distance - b.distance)
    .slice(0, MAX_PAIR_CANDIDATES)

  for (const candidate of candidates) {
    const details = await providerCall(state, () =>
      deps.getTransactionDetails(candidate.id),
    )
    if (details instanceof Indeterminate) return details
    if (
      details.accountId === payerWalletId &&
      details.transactionTypeId === IBEX_LIGHTNING_SEND &&
      paidHashOf(details, "send") === hash
    ) {
      if (bolt11 !== undefined && bolt11Of(details.payment) !== bolt11) return "mismatch"
      return paymentSucceeded(details.payment)
        ? "paid"
        : new Indeterminate("unconfirmed payer")
    }
  }
  return "unpaired"
}

type Verdict = {
  counterpartyWalletId: string | null
  paymentHash?: string
  cacheTtl?: Seconds
}

const definitive = (counterpartyWalletId: string | null): Verdict => ({
  counterpartyWalletId,
  cacheTtl: VERDICT_TTL_SECS,
})

const payeeFromIssuedInvoice = async (
  deps: FlashCounterpartyDeps,
  state: RequestState,
  debit: IbexDetails,
  debitId: string,
  hash: string,
): Promise<Verdict | Indeterminate> => {
  const bolt11 = bolt11Of(debit.payment)
  if (!bolt11 || debit.id !== debitId) return definitive(null)

  const invoice = await providerCall(state, () =>
    deps.invoiceFromHash(hash as PaymentHash),
  )
  if (invoice instanceof Indeterminate) return invoice
  // An external invoice usually returns 404. A short negative cache also
  // allows for a credit that's still becoming visible just after settlement.
  if (!invoice)
    return { counterpartyWalletId: null, cacheTtl: MISSING_ISSUED_INVOICE_TTL_SECS }
  const creditId = invoice.transactionId
  if (
    typeof creditId !== "string" ||
    !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(creditId) ||
    creditId === debitId ||
    typeof invoice.hash !== "string" ||
    invoice.hash.toLowerCase() !== hash ||
    bolt11Of(invoice) !== bolt11
  )
    return definitive(null)
  if (!invoiceSettled(invoice)) return new Indeterminate("unsettled invoice")

  const credit = await providerCall(state, () => deps.getTransactionDetails(creditId))
  if (credit instanceof Indeterminate) return credit
  if (
    credit.id !== creditId ||
    credit.transactionTypeId !== IBEX_LIGHTNING_RECEIVE ||
    typeof credit.accountId !== "string" ||
    !credit.accountId ||
    paidHashOf(credit, "receive") !== hash ||
    bolt11Of(credit.invoice) !== bolt11
  )
    return definitive(null)
  if (!invoiceSettled(credit.invoice)) return new Indeterminate("unsettled credit")
  return definitive(credit.accountId)
}

const resolveCounterpartyWalletId = async ({
  deps,
  state,
  lookup,
}: {
  deps: FlashCounterpartyDeps
  state: RequestState
  lookup: FlashCounterpartyLookup
}): Promise<Verdict | Indeterminate> => {
  const details = await providerCall(state, () =>
    deps.getTransactionDetails(lookup.ibexTransactionId),
  )
  if (details instanceof Indeterminate) return details

  // The row must be what the list said it was, on the caller's own wallet.
  if (
    details.accountId !== lookup.walletId ||
    details.transactionTypeId !== ibexTypeFor(lookup.direction)
  ) {
    baseLogger.warn(
      { walletId: lookup.walletId, ibexTransactionId: lookup.ibexTransactionId },
      "flashCounterparty: IBEX details disagree with the history row",
    )
    return definitive(null)
  }

  const hash = paidHashOf(details, lookup.direction)
  if (!hash) return definitive(null)
  // The viewer's own leg must have completed: an in-flight or failed send, or
  // an unsettled invoice, names nobody.
  if (!completed(details, lookup.direction))
    return new Indeterminate("unsettled transaction")

  const verified = await deps.findVerified(hash)
  if (verified instanceof Error) return new Indeterminate("verified read")
  if (verified) {
    if (lookup.direction === "receive" && verified.recipientWalletId === lookup.walletId)
      return definitive(verified.senderWalletId)
    if (lookup.direction === "send" && verified.senderWalletId === lookup.walletId)
      return definitive(verified.recipientWalletId)
    return definitive(null)
  }

  const markers = await deps.listMarkers(hash)
  if (markers instanceof Error) return new Indeterminate("markers")
  const intraledger = markers.filter(
    (m) => m.origin === InternalTransferOrigin.Intraledger,
  )

  if (lookup.direction === "send") {
    const mine = intraledger.find(
      (m) => m.senderWalletId === lookup.walletId && m.recipientWalletId,
    )
    if (!mine?.recipientWalletId) {
      // Special-purpose internal transfers have their own attribution rules.
      if (
        markers.some(
          (m) =>
            m.origin !== InternalTransferOrigin.LnSend &&
            m.origin !== InternalTransferOrigin.LnurlSend,
        )
      )
        return definitive(null)
      return payeeFromIssuedInvoice(deps, state, details, lookup.ibexTransactionId, hash)
    }
    // A completed debit establishes the payee of the invoice Flash minted.
    // A permanent legacy pair is written only after observing both settled legs.
    return definitive(mine.recipientWalletId)
  }

  const claim = claimedPayer(markers, intraledger, lookup.walletId)
  if (!claim) return definitive(null)
  const { payerWalletId, via } = claim

  // ln-send: both settled legs must carry the identical BOLT11 string.
  let bolt11: string | undefined
  if (via === "ln-send") {
    bolt11 = bolt11Of(details.invoice)
    if (!bolt11) return definitive(null)
  }

  const paired = await payerSendRowHasHash({
    deps,
    state,
    payerWalletId,
    hash,
    bolt11,
    lookup,
  })
  if (paired instanceof Indeterminate) return paired
  if (paired === "mismatch") return definitive(null)
  if (paired === "unpaired")
    return { counterpartyWalletId: null, paymentHash: hash, cacheTtl: UNPAIRED_TTL_SECS }

  // Only the intraledger pair is stored; an ln-send pair lives in the cache.
  if (via === "ln-send") return definitive(payerWalletId)
  await recordQuietly(deps, {
    paymentHash: hash,
    senderWalletId: payerWalletId,
    recipientWalletId: lookup.walletId,
    source: "history-pair",
  })
  return definitive(payerWalletId)
}

// Give a row time to reach its credit before later rows consume all the
// provider calls reading only debits. Cache hits bypass this queue entirely.
const resolveUncached = async (
  args: Parameters<typeof resolveCounterpartyWalletId>[0],
) => {
  const { state } = args
  while (state.activeLookups >= MAX_CONCURRENT_PROVIDER_CALLS) {
    await new Promise<void>((resolve) => state.waiting.push(resolve))
  }
  state.activeLookups += 1
  try {
    return await resolveCounterpartyWalletId(args)
  } finally {
    state.activeLookups -= 1
    state.waiting.shift()?.()
  }
}

/**
 * The one Flash wallet the markers say tried to pay this receive, or
 * undefined. Only a candidate: the caller still needs S's settled debit.
 */
const claimedPayer = (
  markers: InternalTransferInvoiceRecord[],
  intraledger: InternalTransferInvoiceRecord[],
  walletId: string,
): { payerWalletId: string; via: "intraledger" | "ln-send" } | undefined => {
  const toMe = intraledger.filter(
    (m) => m.recipientWalletId === walletId && m.senderWalletId,
  )
  if (toMe.length > 0) {
    // Every marker for the hash, whatever its origin, must name one payer: a
    // second Flash wallet that also tried to pay it makes the payer ambiguous.
    const claimants = new Set(markers.map((m) => m.senderWalletId ?? ""))
    const payerWalletId = toMe[0].senderWalletId
    return claimants.size === 1 && payerWalletId
      ? { payerWalletId, via: "intraledger" }
      : undefined
  }
  // A scanned bolt11: exactly one marker, an ln-send naming its payer and no
  // payee. Any other marker (a second payer, an LNURL or split mark, a
  // Flash-minted invoice for some wallet) leaves the payer unproven.
  if (markers.length !== 1) return undefined
  const [only] = markers
  if (only.origin !== InternalTransferOrigin.LnSend) return undefined
  if (only.recipientWalletId || !only.senderWalletId) return undefined
  if (only.senderWalletId === walletId) return undefined
  return { payerWalletId: only.senderWalletId, via: "ln-send" }
}

const recordQuietly = async (
  deps: FlashCounterpartyDeps,
  record: VerifiedFlashTransferRecord & { source: VerifiedFlashTransferSource },
) => {
  const recorded = await deps.recordVerified(record)
  if (recorded instanceof Error) {
    baseLogger.warn(
      { paymentHash: record.paymentHash, error: recorded },
      "flashCounterparty: could not persist verified transfer",
    )
  }
}

/** Public username of the counterparty, or null when it must not be shown. */
const shareableUsername = async ({
  deps,
  viewerAccountId,
  counterpartyWalletId,
}: {
  deps: FlashCounterpartyDeps
  viewerAccountId: AccountId
  counterpartyWalletId: string
}): Promise<Username | null> => {
  const wallet = await deps.findWallet(counterpartyWalletId as WalletId)
  if (wallet instanceof Error) return null
  if (wallet.accountId === viewerAccountId) return null
  const account = await deps.findAccount(wallet.accountId)
  if (account instanceof Error) return null
  // Only ordinary users are named. Dealer, bankowner, funder and rewards are
  // system accounts (treasury top-ups, referral payouts, earn rewards pay
  // through the intraledger path); editor is staff.
  if (account.role !== "user") return null
  if (account.contactEnabled !== true) return null
  if (account.status !== AccountStatus.Active) return null
  return account.username ? account.username : null
}

const withTimeout = <T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> =>
  new Promise((resolve) => {
    const timer = setTimeout(() => resolve(fallback), ms)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      () => {
        clearTimeout(timer)
        resolve(fallback)
      },
    )
  })

/**
 * A cached "unpaired" receive was decided before the payer's send row could be
 * matched (in flight, or not yet near the top of the payer's history). The send
 * path may have written the durable record since, so check it (Mongo only, no
 * IBEX) and, when it names this wallet as the payee, replace the cached verdict
 * with the definitive one.
 */
const payerFromLaterRecord = async ({
  deps,
  lookup,
  cacheKey,
  paymentHash,
}: {
  deps: FlashCounterpartyDeps
  lookup: FlashCounterpartyLookup
  cacheKey: string
  paymentHash: string
}): Promise<string | null> => {
  if (lookup.direction !== "receive" || !PaymentHashRegex.test(paymentHash)) return null
  const verified = await deps.findVerified(paymentHash)
  if (verified instanceof Error || !verified) return null
  if (verified.recipientWalletId !== lookup.walletId) return null
  await deps
    .cacheSet(
      cacheKey,
      { counterpartyWalletId: verified.senderWalletId },
      VERDICT_TTL_SECS,
    )
    .catch(() => undefined)
  return verified.senderWalletId
}

const lookupUsername = async ({
  deps,
  state,
  viewerAccountId,
  lookup,
  onNeedsProvider,
}: {
  deps: FlashCounterpartyDeps
  state: RequestState
  viewerAccountId: AccountId
  lookup: FlashCounterpartyLookup
  onNeedsProvider: () => void
}): Promise<string | null> => {
  if (!state.ownWalletIds) {
    state.ownWalletIds = deps
      .listWalletIdsForAccount(viewerAccountId)
      .then((ids) => (ids instanceof Error ? ids : new Set(ids)))
  }
  const own = await state.ownWalletIds
  if (own instanceof Error || !own.has(lookup.walletId)) return null

  const rowKey = `${lookup.walletId}:${lookup.ibexTransactionId}`
  const cacheKey = `${CACHE_PREFIX}:${rowKey}`
  let counterpartyWalletId: string | null
  let cached = await deps.cacheGet(cacheKey).catch(() => undefined)
  if (!cached) {
    // A name cached before v2 was proven and stays; "nobody" is re-decided.
    const legacy = await deps
      .cacheGet(`${LEGACY_CACHE_PREFIX}:${rowKey}`)
      .catch(() => undefined)
    if (legacy?.counterpartyWalletId) cached = legacy
  }
  if (cached) {
    counterpartyWalletId = cached.counterpartyWalletId
    if (counterpartyWalletId === null && cached.paymentHash) {
      counterpartyWalletId = await payerFromLaterRecord({
        deps,
        lookup,
        cacheKey,
        paymentHash: cached.paymentHash,
      })
    }
  } else {
    onNeedsProvider()
    let running = runningLookups.get(rowKey)
    if (!running) {
      running = resolveUncached({ deps, state, lookup }).finally(() =>
        runningLookups.delete(rowKey),
      )
      runningLookups.set(rowKey, running)
    }
    const verdict = await running
    if (verdict instanceof Indeterminate) return null
    if (verdict.cacheTtl) {
      await deps
        .cacheSet(
          cacheKey,
          verdict.paymentHash
            ? {
                counterpartyWalletId: verdict.counterpartyWalletId,
                paymentHash: verdict.paymentHash,
              }
            : { counterpartyWalletId: verdict.counterpartyWalletId },
          verdict.cacheTtl,
        )
        .catch(() => undefined)
    }
    counterpartyWalletId = verdict.counterpartyWalletId
  }
  if (!counterpartyWalletId) return null
  return shareableUsername({ deps, viewerAccountId, counterpartyWalletId })
}

/**
 * Resolver entry point. `requestKey` is the GraphQL context object, so the
 * provider-call budget and dedupe are per request. Returns null for anything
 * it cannot prove, including a caller that is not signed in or does not own
 * the row's wallet.
 *
 * With `waitForProvider: false` a row that no earlier lookup has settled is null
 * at once, while its lookup goes on and caches the answer for the next request.
 */
export const getFlashCounterpartyUsername = async ({
  requestKey,
  viewerAccountId,
  lookup,
  deps = defaultDeps(),
  timeoutMs = LOOKUP_TIMEOUT_MS,
  waitForProvider = true,
}: {
  requestKey: object
  viewerAccountId: AccountId | undefined
  lookup: FlashCounterpartyLookup | undefined
  deps?: FlashCounterpartyDeps
  timeoutMs?: number
  waitForProvider?: boolean
}): Promise<string | null> => {
  if (!viewerAccountId || !lookup) return null
  const state = stateFor(requestKey)
  const dedupeKey = `${viewerAccountId}:${lookup.walletId}:${lookup.ibexTransactionId}`
  let result = state.results.get(dedupeKey)
  if (!result) {
    let onNeedsProvider: () => void = () => undefined
    const needsProvider = new Promise<void>((resolve) => {
      onNeedsProvider = resolve
    })
    const username = lookupUsername({
      deps,
      state,
      viewerAccountId,
      lookup,
      onNeedsProvider,
    }).catch((error) => {
      baseLogger.warn(
        { error, ibexTransactionId: lookup.ibexTransactionId },
        "flashCounterparty: lookup failed",
      )
      return null
    })
    result = { username, needsProvider }
    state.results.set(dedupeKey, result)
  }
  const answer = waitForProvider
    ? result.username
    : Promise.race([result.username, result.needsProvider.then(() => null)])
  return withTimeout(answer, timeoutMs, null)
}
