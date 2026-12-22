import { PaymentSendStatus } from "@domain/bitcoin/lightning"
import { ValidationError } from "@domain/shared"

import { RepositoryError } from "@domain/errors"
import { AccountsRepository, WalletsRepository } from "@services/mongoose"
import Ibex from "@services/ibex/client"

import { notifyOpsEvent } from "@services/alerts/ops-events"
import ErpNext, { CashoutId } from "@services/frappe/ErpNext"
import { CashoutDraftError, CashoutSubmitError } from "@services/frappe/errors"
import { baseLogger } from "@services/logger"
import { FailedIbexPayment, IbexError } from "@services/ibex/errors"
import { paymentSendStatusOrPending } from "@services/ibex/payment-status"
import { Cashout } from "@config"

import { authorizeWalletSpend } from "@app/wallets/authorize-wallet-spend"

import { CashoutRiskSignals, formatRiskRemarks } from "./risk-signals/signals"
import { CashoutDetails, ValidationInputs } from "./types"
import { CashoutValidator } from "./Validator"
import Offer from "./Offer"

// Only way to construct a ValidOffer is using the static method which contains validations
class ValidOffer extends Offer {
  readonly wallet: Wallet
  readonly account: Account

  private constructor(o: ValidationInputs) {
    const { wallet, account, ...details } = o
    super(details)
    this.wallet = wallet
    this.account = account
  }

  static from = async (
    details: CashoutDetails,
  ): Promise<ValidOffer | ValidationError> => {
    const wallet = await WalletsRepository().findById(details.payment.userAcct)
    if (wallet instanceof RepositoryError) return new ValidationError(wallet)

    const account = await AccountsRepository().findById(wallet.accountId)
    if (account instanceof RepositoryError) return new ValidationError(account)

    const inputs: ValidationInputs = { ...details, wallet, account }
    const validation = await CashoutValidator(inputs)

    if (Array.isArray(validation)) return new ValidationError(validation)

    return new ValidOffer(validation)
  }

  private notifyStepFailed(step: string, error: Error): void {
    notifyOpsEvent({
      flow: "cashout",
      phase: "failed",
      status: "failed",
      accountId: this.account.id,
      step,
      error: error.constructor.name,
    })
  }

  // `riskSignals` are flag only (ENG-889): they ride on the ERPNext draft and
  // the internal notice, and never change whether the cash-out goes ahead.
  //
  // `accountId` is the signed-in caller, not `this.account`: that one was read
  // from the wallet, so it would always own it.
  async execute({
    accountId,
    riskSignals,
  }: {
    accountId: AccountId
    riskSignals?: CashoutRiskSignals
  }): Promise<InitiatedCashout | Error> {
    const payerWalletId = await authorizeWalletSpend({
      walletId: this.details.payment.userAcct,
      payer: { accountId },
    })
    if (payerWalletId instanceof Error) {
      this.notifyStepFailed("authorizeWalletSpend", payerWalletId)
      return payerWalletId
    }

    const cashoutId = await ErpNext.draftCashout(this, {
      remarks: riskSignals ? formatRiskRemarks(riskSignals) : undefined,
    })
    if (cashoutId instanceof CashoutDraftError) {
      this.notifyStepFailed("draftCashout", cashoutId)
      return cashoutId
    }

    if (!Cashout.SkipPayment) {
      const resp = await Ibex.payInvoice({
        accountId: payerWalletId,
        invoice: this.details.payment.invoice.paymentRequest as unknown as Bolt11,
      })
      if (resp instanceof IbexError) {
        baseLogger.error({ resp }, "Failed to pay invoice for cashout")
        this.notifyStepFailed("payInvoice", resp)
        return resp
      }

      // A 200 from IBEX is not a settlement. The same payInvoiceV2 body that
      // carries a successful send also carries a FAILED one, and reading only
      // `resp instanceof IbexError` here treated both as paid — submitting a
      // cashout in ERPNext, on the fiat-payout rail, with no lightning payment
      // behind it. Unlike cash-wallet-cutover, this path has no
      // balanceVerifier.verifyBalanceMove backstop, so the status field is the
      // only check there is. See @services/ibex/payment-status.
      const paymentStatus = paymentSendStatusOrPending(resp)
      if (paymentStatus === PaymentSendStatus.Failure) {
        const failure = new FailedIbexPayment(
          `IBEX reported the cashout payment as FAILED for cashout ${cashoutId}`,
        )
        baseLogger.error(
          { cashoutId, resp },
          "IBEX reported the cashout payment as failed — not submitting the cashout",
        )
        this.notifyStepFailed("payInvoice", failure)
        return failure
      }
      // Pending is submitted deliberately, not by omission. `pending` here means
      // "IBEX accepted it and has not told us the outcome" — including the
      // unreadable-response case, which paymentSendStatusOrPending reports as
      // pending precisely so a same-key retry cannot pay twice. The cashout is
      // an async, reconciled flow (InitiatedCashout.status is Pending by
      // construction and ops settle the fiat leg against the draft), so holding
      // the ERPNext submit on a payment that probably did settle would strand
      // the user's funds in a draft nobody is watching. Refusing to submit is
      // reserved for the one answer that is definitively negative, above.
    } else {
      baseLogger.warn({ cashoutId }, "Skipping Ibex payment (skipPayment=true)")
    }

    let submitted = await ErpNext.submitCashout(cashoutId)
    if (submitted instanceof CashoutSubmitError) {
      baseLogger.warn({ cashoutId }, "submitCashout failed, retrying")
      submitted = await ErpNext.submitCashout(cashoutId)
      if (submitted instanceof CashoutSubmitError) {
        baseLogger.error(
          { cashoutId },
          "submitCashout failed after retry — manual intervention required",
        )
        this.notifyStepFailed("submitCashout", submitted)
      }
    }
    const erpSubmitted = !(submitted instanceof CashoutSubmitError)

    return new InitiatedCashout(this, cashoutId, erpSubmitted, riskSignals)
  }
}

export default ValidOffer

export class InitiatedCashout {
  readonly status = PaymentSendStatus.Pending
  readonly offer: ValidOffer
  readonly cashoutId: CashoutId
  // False when the ERPNext submit failed after retry (payment made, manual
  // intervention pending). Informational for callers/ops — GraphQL output is
  // unchanged.
  readonly erpSubmitted: boolean
  // Shown on the internal Cashout Initiated notice (ENG-889).
  readonly riskSignals?: CashoutRiskSignals

  constructor(
    offer: ValidOffer,
    cashoutId: CashoutId,
    erpSubmitted = true,
    riskSignals?: CashoutRiskSignals,
  ) {
    this.offer = offer
    this.cashoutId = cashoutId
    this.erpSubmitted = erpSubmitted
    this.riskSignals = riskSignals
  }
}
