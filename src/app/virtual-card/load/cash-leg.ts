import {
  CashoutWalletSelection,
  resolveCashoutWalletSelection,
} from "@app/cash-wallet-cutover/cashout-routing"
import { withIbexRateLimitRetry } from "@app/cash-wallet-cutover/runtime-services"
import { decodeInvoice, PaymentSendStatus } from "@domain/bitcoin/lightning"
import { CouldNotFindWalletFromAccountIdAndCurrencyError } from "@domain/errors"
import { USDAmount, USDTAmount, WalletCurrency } from "@domain/shared"
import { authorizeWalletSpend } from "@app/wallets/authorize-wallet-spend"
import { getBalanceForWallet } from "@app/wallets/get-balance-for-wallet"
import { CardLoadCurrencyMismatchError } from "@services/grid/errors"
import {
  IbexPaymentStatusResponse,
  paymentSendStatusOrPending,
} from "@services/ibex/payment-status"
import Ibex from "@services/ibex/client"
import { UnexpectedIbexResponse } from "@services/ibex/errors"
import { getBankOwnerIbexAccount } from "@services/ledger/caching"
import { baseLogger } from "@services/logger"
import { WalletsRepository } from "@services/mongoose"

// PLAN section 1: every IBEX touch of a card load, behind injected dependencies, so no test
// can reach IBEX. The rule: an answer that cannot tell paid from unpaid is never read as
// unpaid. A bolt11 goes only to the immediate pay; it is never stored, logged or put in an
// error.

type CashWallet = Pick<Wallet, "id" | "accountId" | "currency">
type CashAmount = USDAmount | USDTAmount
export type CashCurrency = "USD" | "USDT"

export type CashLegDeps = {
  addInvoice: (args: {
    accountId: IbexAccountId
    amount: CashAmount
    memo: string
  }) => Promise<{ invoice?: { bolt11?: string; hash?: string } } | Error>
  authorizeSpend: (args: {
    walletId: WalletId
    payer: WalletPayer
  }) => Promise<SpendableWalletId | Error>
  payInvoice: (args: {
    accountId: SpendableWalletId
    invoice: Bolt11
  }) => Promise<IbexPaymentStatusResponse | Error>
  invoiceFromHash: (
    paymentHash: PaymentHash,
  ) => Promise<{ state?: { id?: number | null } | null } | Error>
  getBalance: (args: {
    walletId: WalletId
    currency: WalletCurrency
  }) => Promise<CashAmount | Error>
  resolveSelection: (args: {
    accountId: AccountId
    requestedUserWalletId: WalletId
    bankOwnerUsdWalletId: WalletId
  }) => Promise<CashoutWalletSelection | Error>
  listWallets: (accountId: AccountId) => Promise<CashWallet[] | Error>
  // Not in the order's list: reads the Flash wallet's currency for the same-currency check.
  findWallet: (walletId: WalletId) => Promise<CashWallet | Error>
  bankOwnerWalletId: () => Promise<WalletId>
  sleep: (ms: number) => Promise<void>
}

export const REAL_DEPS_IN_TEST = "real IBEX deps in a test"

// The real wiring. It throws under jest, so a test can never reach IBEX by forgetting to
// inject the fake.
export const defaultCashLegDeps = (): CashLegDeps => {
  if (process.env.JEST_WORKER_ID !== undefined) throw new Error(REAL_DEPS_IN_TEST)
  return {
    addInvoice: (args) => Ibex.addInvoice(args),
    authorizeSpend: (args) => authorizeWalletSpend(args),
    payInvoice: (args) => Ibex.payInvoice(args),
    invoiceFromHash: (paymentHash) => Ibex.invoiceFromHash(paymentHash),
    getBalance: (args) => getBalanceForWallet(args),
    resolveSelection: (args) => resolveCashoutWalletSelection(args),
    listWallets: (accountId) => WalletsRepository().listByAccountId(accountId),
    findWallet: (walletId) => WalletsRepository().findById(walletId),
    bankOwnerWalletId: () => getBankOwnerIbexAccount(),
    sleep: (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
  }
}

const logger = () => baseLogger.child({ module: "card-load-cash-leg" })

const PAYMENT_HASH = /^[0-9a-f]{64}$/i
const PAY_ATTEMPTS = 3
const PAY_RETRY_MS = 1000
const IBEX_INVOICE_STATE_SETTLED = 1
const FALLBACK_EXPIRY_MS = 60 * 1000
const USDT_MICROS_PER_CENT = 10000

const isCashCurrency = (currency: string): currency is CashCurrency =>
  currency === WalletCurrency.Usd || currency === WalletCurrency.Usdt

const wholeCentsDown = (amount: CashAmount): number => {
  if (amount instanceof USDTAmount) {
    return Math.floor(Number(amount.asSmallestUnits()) / USDT_MICROS_PER_CENT)
  }
  return Math.floor(Number(amount.asCents(6)))
}

export type PreparedCash = {
  route: CashoutWalletSelection["route"]
  currency: CashCurrency
  userWalletId: WalletId
  flashWalletId: WalletId
  cashCents: number
}

// Picks the two wallets as the cash-out does and reads the user's cash. The resolver ignores
// the requested wallet on the usdt route and returns it unchanged on legacy_usd, where the
// load must use the account's USD wallet even when a USDT wallet exists.
export const prepareCash = async (
  { accountId }: { accountId: AccountId },
  deps: CashLegDeps,
): Promise<PreparedCash | Error> => {
  const wallets = await deps.listWallets(accountId)
  if (wallets instanceof Error) return wallets
  const usd = wallets.find((w) => w.currency === WalletCurrency.Usd)
  const usdt = wallets.find((w) => w.currency === WalletCurrency.Usdt)
  const requested = usdt ?? usd
  if (requested === undefined) {
    return new CouldNotFindWalletFromAccountIdAndCurrencyError("No cash wallet")
  }

  const bankOwnerUsdWalletId = await deps.bankOwnerWalletId()
  const selection = await deps.resolveSelection({
    accountId,
    requestedUserWalletId: requested.id,
    bankOwnerUsdWalletId,
  })
  if (selection instanceof Error) return selection

  let userWalletId = selection.userWalletId
  if (selection.route === "legacy_usd") {
    if (usd === undefined) {
      return new CardLoadCurrencyMismatchError("No USD wallet on the legacy route")
    }
    userWalletId = usd.id
  }

  const userWallet = wallets.find((w) => w.id === userWalletId)
  if (userWallet === undefined || userWallet.accountId !== accountId) {
    return new CouldNotFindWalletFromAccountIdAndCurrencyError("Cash wallet not found")
  }
  const flashWallet = await deps.findWallet(selection.flashWalletId)
  if (flashWallet instanceof Error) return flashWallet
  if (
    userWallet.currency !== flashWallet.currency ||
    !isCashCurrency(userWallet.currency)
  ) {
    return new CardLoadCurrencyMismatchError("The two wallets differ in currency")
  }
  const currency = userWallet.currency

  const balance = await deps.getBalance({ walletId: userWallet.id, currency })
  if (balance instanceof Error) return balance

  return {
    route: selection.route,
    currency,
    userWalletId: userWallet.id,
    flashWalletId: flashWallet.id,
    cashCents: wholeCentsDown(balance),
  }
}

// The load fields the cash leg reads. A GridCardLoad record fits it.
export type CashLegLoad = {
  loadId?: string
  amountCents: number
  currency: CashCurrency
  userWalletId?: string
  flashWalletId?: string
}

export type MintedInvoice = {
  paymentHash: PaymentHash
  expiresAt: Date
  // Only for the immediate pay: never store, log or put it in an error.
  bolt11: Bolt11
}

const amountOf = ({ amountCents, currency }: CashLegLoad): CashAmount | Error => {
  if (!Number.isInteger(amountCents) || amountCents <= 0) {
    return new Error("The load amount is not a whole positive cent")
  }
  return currency === WalletCurrency.Usdt
    ? USDTAmount.usdCents(String(amountCents))
    : USDAmount.cents(String(amountCents))
}

const mint = async (
  load: CashLegLoad,
  receiverWalletId: string | undefined,
  memo: string,
  deps: CashLegDeps,
): Promise<MintedInvoice | Error> => {
  if (receiverWalletId === undefined) {
    return new Error("The load has no receiving wallet")
  }
  const amount = amountOf(load)
  if (amount instanceof Error) return amount
  let answer: Awaited<ReturnType<CashLegDeps["addInvoice"]>>
  try {
    answer = await deps.addInvoice({
      accountId: receiverWalletId as IbexAccountId,
      amount,
      memo,
    })
  } catch {
    return new UnexpectedIbexResponse("The invoice could not be created")
  }
  if (answer instanceof Error) return answer
  const bolt11 = answer.invoice?.bolt11
  if (typeof bolt11 !== "string" || bolt11 === "") {
    return new UnexpectedIbexResponse("Bolt11 field not found.")
  }
  const decoded = decodeInvoice(bolt11)
  const paymentHash =
    decoded instanceof Error ? answer.invoice?.hash : decoded.paymentHash
  if (typeof paymentHash !== "string" || !PAYMENT_HASH.test(paymentHash)) {
    return new UnexpectedIbexResponse("Could not read the invoice hash")
  }
  const expiresAt =
    decoded instanceof Error
      ? new Date(Date.now() + FALLBACK_EXPIRY_MS)
      : decoded.expiresAt
  logger().info({ loadId: load.loadId, paymentHash, memo }, "card load invoice minted")
  return { paymentHash: paymentHash as PaymentHash, expiresAt, bolt11: bolt11 as Bolt11 }
}

// The debit: an invoice on the Flash wallet, which the user's wallet pays.
export const mintDebitInvoice = (load: CashLegLoad, deps: CashLegDeps) =>
  mint(load, load.flashWalletId, "Visa card load", deps)

// The refund: an invoice on the user's wallet, which the Flash wallet pays.
export const mintRefundInvoice = (load: CashLegLoad, deps: CashLegDeps) =>
  mint(load, load.userWalletId, "Visa card load returned", deps)

export type PayOutcome =
  | { kind: "succeeded"; transactionId?: string }
  | { kind: "failed" }
  | { kind: "unknown" }

// Only a status of 429 proves the pay was refused. The shared helper also matches the text
// "too many requests", which could turn an unknown pay into a failed one.
const isStatus429 = (error: Error): boolean => {
  const candidate = error as { httpCode?: unknown; status?: unknown }
  return candidate.httpCode === 429 || candidate.status === 429
}

const pay = async (
  load: CashLegLoad,
  walletId: string | undefined,
  payer: WalletPayer,
  bolt11: Bolt11,
  deps: CashLegDeps,
): Promise<PayOutcome> => {
  // No payer means no pay was sent: nothing moved.
  if (walletId === undefined) return { kind: "failed" }
  // Refused here, before IBEX is asked: nothing moved either.
  const payerWalletId = await deps.authorizeSpend({
    walletId: walletId as WalletId,
    payer,
  })
  if (payerWalletId instanceof Error) return { kind: "failed" }
  let outcome: PayOutcome
  try {
    const answer = await withIbexRateLimitRetry({
      operation: () => deps.payInvoice({ accountId: payerWalletId, invoice: bolt11 }),
      maxAttempts: PAY_ATTEMPTS,
      retryDelayMs: PAY_RETRY_MS,
      sleepFn: deps.sleep,
    })
    if (answer instanceof Error) {
      // A structural 429 after the last attempt is IBEX refusing the call: nothing was paid.
      outcome = isStatus429(answer) ? { kind: "failed" } : { kind: "unknown" }
    } else {
      const status = paymentSendStatusOrPending(answer)
      if (status === PaymentSendStatus.Success) {
        const id = answer.transaction?.id
        outcome =
          typeof id === "string" && id !== ""
            ? { kind: "succeeded", transactionId: id }
            : { kind: "succeeded" }
      } else if (status === PaymentSendStatus.Failure) {
        outcome = { kind: "failed" }
      } else {
        outcome = { kind: "unknown" }
      }
    }
  } catch (thrown) {
    const error = thrown instanceof Error ? thrown : new Error("non-error thrown")
    outcome = isStatus429(error) ? { kind: "failed" } : { kind: "unknown" }
  }
  logger().info(
    {
      loadId: load.loadId,
      outcome: outcome.kind,
      transactionId: outcome.kind === "succeeded" ? outcome.transactionId : undefined,
    },
    "card load pay",
  )
  return outcome
}

export const payDebit = (
  { load, bolt11 }: { load: CashLegLoad & { accountId: string }; bolt11: Bolt11 },
  deps: CashLegDeps,
) =>
  pay(load, load.userWalletId, { accountId: load.accountId as AccountId }, bolt11, deps)

export const payRefund = (
  { load, bolt11 }: { load: CashLegLoad; bolt11: Bolt11 },
  deps: CashLegDeps,
) => pay(load, load.flashWalletId, { system: "card-load" }, bolt11, deps)

// IBEX purges invoices after expiry, paid or not, so only a settled record proves anything.
// There is no "unpaid" answer.
export const checkInvoice = async (
  { paymentHash }: { paymentHash: PaymentHash },
  deps: CashLegDeps,
): Promise<"settled" | "unknown"> => {
  try {
    const record = await deps.invoiceFromHash(paymentHash)
    if (record instanceof Error) return "unknown"
    return record.state?.id === IBEX_INVOICE_STATE_SETTLED ? "settled" : "unknown"
  } catch {
    return "unknown"
  }
}
