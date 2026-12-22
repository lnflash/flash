import { PartialResult } from "@app/partial-result"
import { GridConfig } from "@config"
import { InvalidPaginationArgumentsError } from "@domain/ledger"
import { USDAmount, USDTAmount, WalletCurrency } from "@domain/shared"
import { OnChainNetwork, TxStatus, WalletType } from "@domain/wallets"
import Ibex from "@services/ibex/client"
import { IbexError } from "@services/ibex/errors"
import { baseLogger } from "@services/logger"
import { findCardLoadsByDebitTransactionIds } from "@services/mongoose/grid-card-loads"
import {
  IbexOnChainPendingReceivesRepository,
  PENDING_RECEIVE_WALLET_CURRENCIES,
  withTimeout,
} from "@services/mongoose/ibex-onchain-pending-receives"
import { GResponse200 } from "ibex-client"
import { ConnectionArguments } from "graphql-relay"

import { decodeIbexHistoryCursor, encodeIbexHistoryCursor } from "./ibex-history-cursor"
import { readIbexHistoryPage } from "./ibex-history-page"

// A page of history. `page` is set when the rows were read as one page of a
// longer list, with a cursor for each row of `slice`.
export type TransactionsPage<T> = PaginatedArray<T> & {
  page?: {
    cursors: string[]
    endCursor: string | null
    hasNextPage: boolean
  }
}

export const getTransactionsForWallets = async ({
  wallets,
  paginationArgs,
  includePendingOnChain = true,
}: {
  wallets: Wallet[]
  paginationArgs?: PaginationArgs
  // ENG-925: prepend the wallets' unconfirmed on-chain receives. Off for
  // exports, which list settled history only.
  includePendingOnChain?: boolean
}): Promise<PartialResult<TransactionsPage<IbexTransaction>>> => {
  // `last` reads the oldest rows, and no limit at all reads everything (the
  // export): neither pages.
  if (paginationArgs?.first != null && paginationArgs.last == null) {
    return getTransactionsPage({
      wallets,
      first: paginationArgs.first,
      after: paginationArgs.after ?? undefined,
      includePendingOnChain,
    })
  }

  const ibexCalls = await Promise.all(
    wallets.map(({ id }) =>
      Ibex.getAccountTransactions({
        account_id: id,
        ...toIbexPaginationArgs(paginationArgs),
      }),
    ),
  )

  const ibexRows = ibexCalls.flatMap((resp) => (resp instanceof IbexError ? [] : resp))
  const labelled = await labelCardLoadHistory({
    wallets,
    ibexRows,
    transactions: toWalletTransactions(ibexRows),
  })

  const pending =
    includePendingOnChain && isFirstPage(paginationArgs)
      ? await listPendingOnChainReceives({ wallets, settledRows: ibexRows })
      : []

  const transactions = [...pending, ...labelled]

  return PartialResult.ok({
    slice: transactions,
    total: transactions.length,
  })
}

const getTransactionsPage = async ({
  wallets,
  first,
  after,
  includePendingOnChain,
}: {
  wallets: Wallet[]
  first: number
  after: string | undefined
  includePendingOnChain: boolean
}): Promise<PartialResult<TransactionsPage<IbexTransaction>>> => {
  const position = after === undefined ? undefined : decodeIbexHistoryCursor(after)
  if (after !== undefined && !position) {
    return PartialResult.err(new InvalidPaginationArgumentsError())
  }

  const history = await readIbexHistoryPage({
    // The only wallets whose rows this history lists; see
    // currencyFromIbexCurrencyId.
    walletIds: wallets
      .filter(
        ({ currency, type }) =>
          type !== WalletType.External &&
          (currency === WalletCurrency.Usd || currency === WalletCurrency.Usdt),
      )
      .map(({ id }) => id),
    first,
    after: position,
    toItem: (row): IbexTransaction | undefined => toWalletTransactions([row])[0],
  })
  if (history instanceof IbexError && position) return PartialResult.err(history)

  const settledRows =
    history instanceof IbexError
      ? []
      : [...history.entries.map(({ row }) => row), ...history.lookahead]
  const pending =
    includePendingOnChain && !position
      ? (await listPendingOnChainReceives({ wallets, settledRows })).slice(0, first)
      : []

  if (history instanceof IbexError) {
    // Pending receives are our own records: show them, with the settled rows
    // still to load.
    if (pending.length === 0) return PartialResult.err(history)
    const cursor = encodeIbexHistoryCursor({ until: Date.now(), wallets: {} })
    return PartialResult.ok({
      slice: pending,
      total: pending.length,
      page: { cursors: pending.map(() => cursor), endCursor: cursor, hasNextPage: true },
    })
  }

  // Pending rows take their places in the page; the settled rows they push out
  // open the next one.
  const entries = history.entries.slice(0, first - pending.length)
  const pushedOut = history.entries.length - entries.length
  const labelled = await labelCardLoadHistory({
    wallets,
    ibexRows: entries.map(({ row }) => row),
    transactions: entries.map(({ item }) => item),
  })

  const slice = [...pending, ...labelled]
  const hasNextPage = history.hasNextPage || pushedOut > 0
  const endPosition =
    pushedOut > 0
      ? (entries[entries.length - 1]?.position ?? history.startPosition)
      : history.endPosition
  return PartialResult.ok({
    slice,
    total: slice.length,
    page: {
      cursors: [
        // Nothing settled was shown yet at a pending row.
        ...pending.map(() => encodeIbexHistoryCursor(history.startPosition)),
        ...entries.map((entry) => encodeIbexHistoryCursor(entry.position)),
      ],
      endCursor:
        slice.length > 0 || hasNextPage ? encodeIbexHistoryCursor(endPosition) : null,
      hasNextPage,
    },
  })
}

// Pending rows go on the first page only, so a cursor never lands on one and
// later pages stay stable. A `last` request reads oldest-first: no pending.
const isFirstPage = (args: PaginationArgs | undefined): boolean =>
  !args || (!args.after && !args.before && args.last == null)

// Extra fields a settled IBEX row may carry beyond the published schema; used
// only to match a settled row to a pending one.
type IbexRowWithChainRefs = GResponse200[number] & {
  networkTransactionId?: unknown
  transactionHash?: unknown
  txid?: unknown
  hash?: unknown
}

const settledRefsOf = (rows: GResponse200): Set<string> => {
  const refs = new Set<string>()
  for (const row of rows as IbexRowWithChainRefs[]) {
    for (const value of [
      row.id,
      row.networkTransactionId,
      row.transactionHash,
      row.txid,
      row.hash,
    ]) {
      if (typeof value === "string" && value) refs.add(value)
    }
  }
  return refs
}

// ENG-925: the wallets' open on-chain receives (seen by the IBEX webhook, not
// yet settled), newest first. A receive IBEX already lists as settled (same
// IBEX transaction id or bitcoin txid) is dropped, so the window between
// settlement and the CONFIRMED webhook never shows it twice. USD and USDT
// wallets only: their settled rows are the ones this history lists. A store
// error or a read slower than PENDING_RECEIVES_TIMEOUT_MS hides the pending
// rows; it never fails or stalls the history.
export const listPendingOnChainReceives = async ({
  wallets,
  settledRows,
}: {
  wallets: Wallet[]
  settledRows: GResponse200
}): Promise<IbexTransaction[]> => {
  const walletsById = new Map(
    wallets
      .filter((wallet) => PENDING_RECEIVE_WALLET_CURRENCIES.includes(wallet.currency))
      .map((wallet) => [wallet.id as string, wallet]),
  )
  if (walletsById.size === 0) return []
  const records = await withTimeout(
    IbexOnChainPendingReceivesRepository().listOpenByWalletIds({
      walletIds: [...walletsById.keys()],
    }),
  )
  if (records instanceof Error) {
    baseLogger.warn(
      { err: records },
      "could not list pending on-chain receives; history shows settled only",
    )
    return []
  }

  const settledRefs = settledRefsOf(settledRows)
  return records.flatMap((record) => {
    const wallet = walletsById.get(record.walletId)
    if (!wallet) return []
    const refs = [record.ibexTransactionId, record.ibexLedgerTransactionId, record.txid]
    if (refs.some((ref) => ref && settledRefs.has(ref))) return []
    return [toPendingOnChainTransaction(record, wallet.currency)]
  })
}

export const toPendingOnChainTransaction = (
  record: IbexOnChainPendingReceiveRecord,
  walletCurrency: WalletCurrency,
): WalletOnChainSettledTransaction => {
  // Amounts as IBEX reports them for the credited account, mapped exactly as
  // a settled row is.
  const amount = Number.isFinite(record.amount) ? Math.abs(record.amount as number) : 0
  return {
    walletId: record.walletId as WalletId,
    settlementAmount: toSettlementMinorUnit(amount, walletCurrency),
    settlementFee: zeroSettlementMinorUnit(walletCurrency),
    settlementCurrency: walletCurrency,
    settlementDisplayAmount: `${amount}` as DisplayCurrencyMajorAmount,
    settlementDisplayFee: "0" as DisplayCurrencyMajorAmount,
    settlementDisplayPrice: {
      base: 0n,
      offset: 0n,
      displayCurrency: "USD" as DisplayCurrency,
      walletCurrency,
    },
    createdAt: new Date(record.createdAt),
    id: record.ibexTransactionId,
    status: TxStatus.Pending,
    memo: null,
    initiationVia: {
      type: "onchain",
      address: (record.address ?? "") as OnChainAddress,
      network: onChainNetworkFromIbexTypeId(record.transactionTypeId),
    },
    settlementVia: {
      type: "onchain",
      transactionHash: (record.txid ?? "") as OnChainTxHash,
      vout: undefined,
    },
  }
}

const currencyFromIbexCurrencyId = (
  currencyId: number | undefined,
): WalletCurrency | undefined => {
  if (currencyId === USDAmount.currencyId) return WalletCurrency.Usd
  if (currencyId === USDTAmount.currencyId) return WalletCurrency.Usdt
  return undefined
}

// Only a row with a real IBEX id, wallet and timestamp can be looked up; the
// resolver re-reads the row from IBEX and checks ownership before trusting it.
const flashCounterpartyLookupFor = (
  trx: GResponse200[number],
): FlashCounterpartyLookup | undefined => {
  if (!trx.id || !trx.accountId || !trx.createdAt) return undefined
  if (trx.transactionTypeId !== 1 && trx.transactionTypeId !== 2) return undefined
  const createdAt = new Date(trx.createdAt)
  if (Number.isNaN(createdAt.getTime())) return undefined
  return {
    walletId: trx.accountId as WalletId,
    ibexTransactionId: trx.id,
    direction: trx.transactionTypeId === 1 ? "receive" : "send",
    createdAt,
    currencyId: trx.currencyId ?? -1,
  }
}

// Only called for the on-chain type ids 3/4, 9/10 and 11/12.
const onChainNetworkFromIbexTypeId = (
  transactionTypeId: number | undefined,
): OnChainNetwork => {
  if (transactionTypeId === 9 || transactionTypeId === 10) return OnChainNetwork.Usdt
  if (transactionTypeId === 11 || transactionTypeId === 12) return OnChainNetwork.Taproot
  return OnChainNetwork.Bitcoin
}

export const toWalletTransactions = (ibexResp: GResponse200): IbexTransaction[] => {
  return ibexResp.flatMap((trx) => {
    const currency = currencyFromIbexCurrencyId(trx.currencyId)

    if (!currency) {
      baseLogger.error(
        `Failed to parse Ibex transaction currency. Excluding transaction from list. { WalletId: ${trx.accountId}, TransactionId: ${trx.id}, currencyId: ${trx.currencyId} }`,
      )
      // A row with an unrecognized currency cannot be represented truthfully;
      // excluding it beats fabricating a USD row or emitting a source the
      // NonNull initiationVia/settlementVia unions cannot resolve (which fails
      // the whole transaction list query for the account).
      return []
    }

    const settlementDisplayPrice: WalletMinorUnitDisplayPrice<
      WalletCurrency,
      DisplayCurrency
    > = {
      base: trx.exchangeRateCurrencySats
        ? BigInt(Math.floor(trx.exchangeRateCurrencySats))
        : 0n,
      offset: 0n, // what is this?
      displayCurrency: "USD" as DisplayCurrency,
      walletCurrency: currency,
    }

    const baseTrx: BaseWalletTransaction = {
      walletId: (trx.accountId || "") as WalletId,
      settlementAmount: toSettlementAmount(trx.amount, trx.transactionTypeId, currency),
      settlementFee: toSettlementMinorUnit(trx.networkFee, currency),
      settlementCurrency: currency,
      settlementDisplayAmount: toSettlementDisplayAmount(
        trx.amount,
        trx.transactionTypeId,
      ),
      settlementDisplayFee: `${trx.networkFee}`,
      settlementDisplayPrice: settlementDisplayPrice,
      createdAt: trx.createdAt ? new Date(trx.createdAt) : new Date(), // should always return
      id: trx.id || "null", // "LedgerTransactionId" - this is likely unused
      status: "success" as TxStatus, // assuming Ibex returns on completed
      memo: null, // query transaction details
    }

    switch (trx.transactionTypeId) {
      case 1:
      case 2:
        return {
          ...baseTrx,
          // Ibex does not provide paymentHash, pubkey and preimage in transactions endpoint. To get these fields,
          // we need to query the transaction details for each trx individually.
          initiationVia: { type: "lightning", paymentHash: "", pubkey: "" },
          settlementVia: {
            type: "lightning",
            revealedPreImage: undefined,
            flashCounterpartyLookup: flashCounterpartyLookupFor(trx),
          },
        } as WalletLnSettledTransaction
      // IBEX type ids per GET /v2/transaction-types/all: 1/2 Lightning
      // receive/send, 3/4 On-Chain receive/send, 5 Fund, 6 Defund, 7 Bank
      // Deposit, 8 Bank Withdrawal, 9/10 Crypto receive/send (USDT), 11/12
      // Taproot receive/send. Bank/funding ops (5-8) are org-level and
      // intentionally left to the logged fallback below.
      case 3:
      case 4:
      case 9:
      case 10:
      case 11:
      case 12:
        return {
          ...baseTrx,
          // Ibex does not provide paymentHash, pubkey and preimage in transactions endpoint. To get these fields,
          // we need to query the transaction details for each trx individually.
          initiationVia: {
            type: "onchain",
            address: "",
            network: onChainNetworkFromIbexTypeId(trx.transactionTypeId),
          },
          settlementVia: { type: "onchain", transactionHash: "", vout: undefined },
        } as WalletOnChainSettledTransaction // assuming Ibex only gives us settled
      default:
        baseLogger.error(
          `Failed to parse Ibex transaction type. Rendering as intraledger. { WalletId: ${baseTrx.walletId}, TransactionId: ${trx.id}, transactionTypeId: ${trx.transactionTypeId} }`,
        )
        // Amounts and currency are valid even when the IBEX type id is not
        // recognized; render as a generic intraledger transaction (all union
        // fields nullable) rather than hiding money movement or emitting a
        // source the unions cannot resolve. Accepted caveat: the sign
        // convention (send = negative) is only known for recognized type ids,
        // so an unrecognized send type renders positive until its id is
        // added to the switch above.
        return {
          ...baseTrx,
          initiationVia: {
            type: "intraledger",
            counterPartyWalletId: undefined,
            counterPartyUsername: undefined,
          },
          settlementVia: {
            type: "intraledger",
            counterPartyWalletId: undefined,
            counterPartyUsername: null,
          },
        } as IntraLedgerTransaction
    }
  })
}

// Only while the card load feature is on: a settled Lightning send (IBEX type 2)
// that paid for a card load shows "Visa card" and loses its Flash counterparty
// lookup, so the row reads as a card load rather than a transfer.
export const labelCardLoadHistory = async ({
  wallets,
  ibexRows,
  transactions,
}: {
  wallets: Wallet[]
  ibexRows: GResponse200
  transactions: IbexTransaction[]
}): Promise<IbexTransaction[]> => {
  if (!(GridConfig.enabled && GridConfig.load.enabled)) return transactions

  const walletIds = new Set(wallets.map((wallet) => wallet.id as string))
  const sendIdsByWallet = new Map<string, string[]>()
  for (const row of ibexRows) {
    if (row.transactionTypeId !== 2 || !row.id || !row.accountId) continue
    if (!walletIds.has(row.accountId)) continue
    const ids = sendIdsByWallet.get(row.accountId) ?? []
    if (!ids.includes(row.id)) ids.push(row.id)
    sendIdsByWallet.set(row.accountId, ids)
  }
  if (sendIdsByWallet.size === 0) return transactions

  const loadIdsByWallet = new Map<string, Set<string>>()
  await Promise.all(
    [...sendIdsByWallet.entries()].map(async ([walletId, transactionIds]) => {
      const loads = await findCardLoadsByDebitTransactionIds({
        userWalletId: walletId,
        transactionIds,
      })
      if (loads instanceof Error) {
        baseLogger.warn(
          { walletId, errName: loads.name },
          "could not label card loads in wallet history",
        )
        return
      }
      const loadIds = loads
        .map((load) => load.debit?.transactionId)
        .filter((id): id is string => typeof id === "string" && id.length > 0)
      if (loadIds.length > 0) loadIdsByWallet.set(walletId, new Set(loadIds))
    }),
  )
  if (loadIdsByWallet.size === 0) return transactions

  return transactions.map((transaction) => {
    if (transaction.initiationVia.type !== "lightning") return transaction
    // A send renders negative; a receive with the same IBEX id stays as it is.
    if (transaction.settlementVia.type !== "lightning") return transaction
    if (transaction.settlementAmount >= 0) return transaction
    const loadIds = loadIdsByWallet.get(transaction.walletId ?? "")
    if (!loadIds?.has(transaction.id)) return transaction
    const settlementVia = { ...transaction.settlementVia }
    delete settlementVia.flashCounterpartyLookup
    return { ...transaction, memo: "Visa card", settlementVia } as IbexTransaction
  })
}

type SettlementMinorUnitAmount = Satoshis | UsdCents | UsdtCents

const toUsdtCents = (amount: number): UsdtCents => {
  const usdtAmount = USDTAmount.fromNumber(amount.toString())
  if (usdtAmount instanceof Error) {
    baseLogger.error({ err: usdtAmount, amount }, "Failed to parse IBEX USDT amount")
    return 0 as UsdtCents
  }
  return Number(usdtAmount.asUsdCents()) as UsdtCents
}

const zeroSettlementMinorUnit = (currency: WalletCurrency): SettlementMinorUnitAmount => {
  if (currency === WalletCurrency.Usd) return 0 as UsdCents
  if (currency === WalletCurrency.Usdt) return 0 as UsdtCents
  return 0 as Satoshis
}

const toSettlementMinorUnit = (
  amount: number | undefined,
  currency: WalletCurrency,
): SettlementMinorUnitAmount => {
  if (amount === undefined) return zeroSettlementMinorUnit(currency)
  if (currency === WalletCurrency.Usd) return amount as UsdCents
  if (currency === WalletCurrency.Usdt) return toUsdtCents(amount)
  return amount as Satoshis
}

// Sends render negative: Lightning send (2), On-Chain send (4), Crypto send
// (10), Taproot send (12).
const IBEX_SEND_TYPE_IDS = [2, 4, 10, 12]

const isIbexSendType = (transactionTypeId: number | undefined): boolean =>
  transactionTypeId !== undefined && IBEX_SEND_TYPE_IDS.includes(transactionTypeId)

const toSettlementAmount = (
  ibexAmount: number | undefined,
  transactionTypeId: number | undefined,
  currency: WalletCurrency,
): SettlementMinorUnitAmount => {
  if (ibexAmount === undefined) {
    baseLogger.warn("Ibex did not return transaction amount")
    return toSettlementMinorUnit(ibexAmount, currency)
  }
  const amt = isIbexSendType(transactionTypeId) ? -1 * ibexAmount : ibexAmount
  return toSettlementMinorUnit(amt, currency)
}

const toSettlementDisplayAmount = (
  ibexAmount: number | undefined,
  transactionTypeId: number | undefined,
): string => {
  if (ibexAmount === undefined) return `${ibexAmount}`
  const amount = isIbexSendType(transactionTypeId) ? -1 * ibexAmount : ibexAmount
  return `${amount}`
}

enum SortOrder {
  RECENT = "settledAt",
  OLDEST = "-settledAt",
}

type IbexPaginationArgs = {
  page?: number | undefined // ibex default (0) start at page 0
  limit?: number | undefined // ibex default (0) returns all
  sort?: SortOrder | undefined // defaults to SortOrder.RECENT
}

export function toIbexPaginationArgs(
  args: ConnectionArguments | undefined,
): IbexPaginationArgs {
  const DEFAULTS = {
    page: 0,
    limit: 0,
    sort: SortOrder.RECENT,
  }

  // Prefer 'first' over 'last')
  if (args && args.first != null) {
    return {
      ...DEFAULTS,
      limit: args.first,
      sort: SortOrder.RECENT,
    }
  } else if (args && args.last != null) {
    return {
      ...DEFAULTS,
      limit: args.last,
      sort: SortOrder.OLDEST,
    }
  } else return DEFAULTS
}
