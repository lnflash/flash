import { resolveCashoutWalletSelection } from "@app/cash-wallet-cutover/cashout-routing"
import { AbuseStrikeReasons, recordAbuseStrike } from "@app/accounts/record-abuse-strike"
import { authorizeWalletSpend } from "@app/wallets/authorize-wallet-spend"
import { Cashout } from "@config"
import { decodeInvoice } from "@domain/bitcoin/lightning"
import { CacheServiceError } from "@domain/cache"
import { USDAmount, USDTAmount, ValidationError } from "@domain/shared"
import Ibex from "@services/ibex/client"
import { UnexpectedIbexResponse } from "@services/ibex/errors"
import { getBankOwnerIbexAccount } from "@services/ledger/caching"

import { AccountCashoutHeldError } from "@domain/accounts"
import { RepositoryError } from "@domain/errors"
import { notifyOpsEvent, toDisplayAmount } from "@services/alerts/ops-events"
import { EmailService } from "@services/email"
import ErpNext from "@services/frappe/ErpNext"
import { getFlashFeeDiscountPercent } from "@services/frappe/fee-discounts"
import {
  BankAccountQueryError,
  BankAccountUpgradeRequiredError,
  ExchangeRateQueryError,
} from "@services/frappe/errors"
import { AccountsRepository, WalletsRepository } from "@services/mongoose"

import { capCashoutServiceFee } from "./fee-cap"
import { getCashoutRiskSignalsForAccountId } from "./risk-signals"
import PersistedOffer from "./storage/PersistedOffer"
import Storage from "./storage/Redis"
import { CashoutDetails } from "./types"
import ValidOffer, { InitiatedCashout } from "./ValidOffer"

const config = {
  ...Cashout.OfferConfig,
}

// ENG-889: the cash-out hold gate for executeCashout. Returns the refusal, or
// undefined when the account may cash out. Fails closed on a read error.
const refuseIfCashoutHeld = async ({
  accountId,
  displayAmount,
  offerId,
}: {
  accountId: AccountId
  displayAmount: ReturnType<typeof toDisplayAmount>
  offerId: OfferId
}): Promise<Error | undefined> => {
  const account = await AccountsRepository().findById(accountId)
  if (account instanceof Error) return account
  if (!account.cashoutHold) return undefined
  notifyOpsEvent({
    flow: "cashout",
    phase: "refused",
    status: "failed",
    accountId,
    amount: displayAmount,
    step: "cashout-hold",
    error: "AccountCashoutHeldError",
    meta: { offerId },
  })
  return new AccountCashoutHeldError()
}

const CashoutManager = {
  createOffer: async (
    walletId: WalletId,
    userPayment: USDAmount,
    bankAccountId: string,
    accountId: AccountId,
  ): Promise<PersistedOffer | Error> => {
    const bankOwnerUsdWalletId = await getBankOwnerIbexAccount()

    const wallet = await WalletsRepository().findById(walletId)
    if (wallet instanceof RepositoryError) return new ValidationError(wallet)
    // Object-level authz: never trust a client-supplied walletId on its own.
    if (wallet.accountId !== accountId)
      return new ValidationError("Wallet does not belong to account")
    const account = await AccountsRepository().findById(wallet.accountId)
    if (account instanceof RepositoryError) return new ValidationError(account)
    // A cash-out hold (ENG-889) refuses before any invoice or offer exists.
    if (account.cashoutHold) return new AccountCashoutHeldError()
    if (!account.erpParty) return new BankAccountUpgradeRequiredError()

    // Source (user) and destination (Flash bank-owner) wallets are resolved from the
    // cutover guard — not from the client-supplied walletId, which is trusted only for
    // wallet-level auth. Post-cutover this routes the debit to the account's USDT wallet
    // and the bank-owner's USDT wallet; pre-cutover it stays on the legacy USD wallets.
    const selection = await resolveCashoutWalletSelection({
      accountId: account.id,
      requestedUserWalletId: walletId,
      bankOwnerUsdWalletId,
    })
    if (selection instanceof Error) return selection

    // 1 USDT = 1 USD; the JMD/USD payout math below stays USD-denominated regardless.
    const paymentAmount =
      selection.route === "usdt"
        ? USDTAmount.usdCents(userPayment.asCents())
        : userPayment
    if (paymentAmount instanceof Error) return paymentAmount

    const invoiceResp = await Ibex.addInvoice({
      accountId: selection.flashWalletId,
      memo: "User withdraw to bank",
      amount: paymentAmount,
      expiration: config.duration,
    })
    if (invoiceResp instanceof Error) return invoiceResp
    if (invoiceResp.invoice?.bolt11 === undefined)
      return new UnexpectedIbexResponse("Bolt11 field not found.")
    const invoice = decodeInvoice(invoiceResp.invoice.bolt11)
    if (invoice instanceof Error) return invoice

    // Flash-fee discount from the operator's Fee Discount whitelist (ERPNext,
    // cached 60s, fail-open to 0 — an unreadable whitelist charges the
    // standard fee, never blocks the offer). Expressed to 0.01% precision as
    // "kept" basis points so the Money math stays in one multiplyBips step.
    const feeDiscountPercent = await getFlashFeeDiscountPercent({
      username: account.username,
      flow: "cashout",
    })
    const fullServiceFee = userPayment.multiplyBips(config.fee)
    const discountedServiceFee =
      feeDiscountPercent > 0
        ? fullServiceFee.multiplyBips(
            BigInt(10000 - Math.round(feeDiscountPercent * 100)) as BasisPoints,
          )
        : fullServiceFee
    // Large cashouts pay at most config.maxFeeCents ($100 by default).
    const serviceFee = capCashoutServiceFee(discountedServiceFee, config.maxFeeCents)
    const usdPayout = userPayment.subtract(serviceFee)

    const bankAccounts = await ErpNext.getBankAccountsByCustomer(account.erpParty!)
    if (bankAccounts instanceof BankAccountQueryError) return bankAccounts
    const bankAccount = bankAccounts.find((b) => b.name === bankAccountId)
    if (!bankAccount)
      return new ValidationError(`Bank account not found: ${bankAccountId}`)

    const isJmdPayout = bankAccount.currency === "JMD"

    // JMD cashout settles at NCB's buy rate, scraped weekly into ERPNext. Fail
    // closed: never build a JMD offer at a guessed rate if the live rate is missing.
    let payout: CashoutDetails["payout"]
    if (isJmdPayout) {
      const exchangeRate = await ErpNext.getCashoutExchangeRate()
      if (exchangeRate instanceof ExchangeRateQueryError) return exchangeRate
      payout = {
        bankAccountId,
        amount: usdPayout.convertAtRate(exchangeRate),
        serviceFee,
        exchangeRate,
      }
    } else {
      payout = { bankAccountId, amount: usdPayout, serviceFee }
    }

    const validated = await ValidOffer.from({
      payment: {
        userAcct: selection.userWalletId,
        flashAcct: selection.flashWalletId,
        invoice,
        amount: paymentAmount,
      },
      payout,
    })
    if (validated instanceof ValidationError) return validated

    const persistedOffer = await Storage.add(validated)
    if (persistedOffer instanceof CacheServiceError) return persistedOffer
    return persistedOffer
  },

  executeCashout: async (
    id: OfferId,
    walletId: WalletId,
    accountId: AccountId,
  ): Promise<InitiatedCashout | Error> => {
    const offer = await Storage.get(id)
    if (offer instanceof Error) return offer

    // Object-level authorization: the presented wallet must belong to the
    // authenticated caller; the offer's settlement wallet may differ from it
    // (e.g. a USDT cash wallet post-cutover while an older client still
    // presents the legacy USD walletId). Both must sit on the caller's account.
    const providedWallet = await WalletsRepository().findById(walletId)
    if (providedWallet instanceof RepositoryError)
      return new ValidationError(providedWallet)
    if (providedWallet.accountId !== accountId)
      return new ValidationError("Wallet does not belong to account")
    const settlementWallet = await WalletsRepository().findById(
      offer.details.payment.userAcct,
    )
    if (settlementWallet instanceof RepositoryError)
      return new ValidationError(settlementWallet)
    if (providedWallet.accountId !== settlementWallet.accountId) {
      // Another account's offer pays out of that account's wallet: the same
      // attempt as naming the wallet, which the middleware cannot see here.
      recordAbuseStrike({ accountId, reason: AbuseStrikeReasons.foreignWalletSend })
      return new ValidationError("Offer is not good for provided wallet.")
    }

    const displayAmount = toDisplayAmount(offer.details.payment.amount)

    // A hold placed after the offer was made (ENG-889) still refuses it. Read
    // fresh from the account, not from the offer, and checked before the offer
    // is consumed, so a released hold leaves the offer usable until it expires.
    // An unreadable account refuses the payout (fail closed). Checked here so a
    // held account is refused before any work, and again just before the offer
    // is consumed (below).
    const held = await refuseIfCashoutHeld({ accountId, displayAmount, offerId: id })
    if (held) return held

    notifyOpsEvent({
      flow: "cashout",
      phase: "initiated",
      status: "pending",
      accountId: providedWallet.accountId,
      amount: displayAmount,
      meta: { offerId: id },
    })

    // Risk signals for the staff member who pays this out (ENG-889). Flag
    // only: the read never throws, is capped by a timeout, and an unreadable
    // signal becomes an "unavailable" line, never a refusal. It runs before
    // validation so the invoice expiry check sees the time after the read: an
    // offer that expires during the read is refused unburned, rather than
    // consumed and drafted against an invoice IBEX can no longer pay. The
    // caller's account is the settlement wallet's account (checked above).
    const riskSignals = await getCashoutRiskSignalsForAccountId({ accountId })

    const validOffer = await ValidOffer.from(offer.details)
    if (validOffer instanceof Error) {
      notifyOpsEvent({
        flow: "cashout",
        phase: "failed",
        status: "failed",
        accountId: providedWallet.accountId,
        amount: displayAmount,
        step: "validation",
        error: validOffer.constructor.name,
        meta: { offerId: id },
      })
      return validOffer
    }

    // The risk read can take seconds: a hold placed during it (by the hourly
    // Bridge customer status watch, or by ops) must still stop this payout.
    const heldNow = await refuseIfCashoutHeld({
      accountId,
      displayAmount,
      offerId: id,
    })
    if (heldNow) return heldNow

    // Before the offer is consumed, so a failed read leaves it usable.
    const payerWalletId = await authorizeWalletSpend({
      walletId: offer.details.payment.userAcct,
      payer: { accountId },
    })
    if (payerWalletId instanceof Error) return payerWalletId

    // Single-use gate (ENG-695): exactly one execution per offer gets past it.
    // It sits after validation, so an offer that fails a transient check (an
    // ERPNext bank-account lookup, say) is not burned and can be retried. It
    // sits before execute(), the only step that drafts the ERPNext cashout and
    // pays IBEX. A Redis error here refuses the payout (fail closed). Once
    // consumed, an offer is never executed again, even if execute() fails: the
    // user needs a new offer, and a partial failure is reconciled by ops.
    const consumed = await Storage.consume(id)
    if (consumed instanceof Error) {
      notifyOpsEvent({
        flow: "cashout",
        phase: "failed",
        status: "failed",
        accountId: providedWallet.accountId,
        amount: displayAmount,
        step: "consumeOffer",
        error: consumed.constructor.name,
        meta: { offerId: id },
      })
      return consumed
    }

    const executedOffer = await validOffer.execute({ payerWalletId, riskSignals })
    if (executedOffer instanceof Error) return executedOffer
    else {
      EmailService.sendCashoutInitiatedEmail(executedOffer)
      // On a partial failure (payment made but ERPNext submit failed after
      // retry) ValidOffer.execute already emitted the terminal failed event —
      // exactly one truthful terminal event per cashout.
      if (executedOffer.erpSubmitted) {
        notifyOpsEvent({
          flow: "cashout",
          phase: "succeeded",
          status: "success",
          accountId: providedWallet.accountId,
          amount: displayAmount,
          meta: { offerId: id, cashoutId: executedOffer.cashoutId },
        })
      }
      return executedOffer
    }
  },
}

export default CashoutManager
