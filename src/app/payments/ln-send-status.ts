import { PaymentSendStatus, paymentHashFromBolt11 } from "@domain/bitcoin/lightning"

import Ibex from "@services/ibex/client"
import { IbexError } from "@services/ibex/errors"
import { paymentSendStatusFromIbexTransactionPayment } from "@services/ibex/payment-status"
import { baseLogger } from "@services/logger"
import {
  findLnSend,
  recordLnSendTransaction,
  storeLnSendFinalStatus,
} from "@services/mongoose/internal-transfer-invoices"
import { addAttributesToCurrentSpan } from "@services/tracing"

const PaymentHashRegex = /^[0-9a-f]{64}$/i

const readableHash = (paymentRequest: string): string | undefined => {
  const paymentHash = paymentHashFromBolt11(paymentRequest)
  return paymentHash && PaymentHashRegex.test(paymentHash) ? paymentHash : undefined
}

/**
 * Notes which IBEX transaction a lightning send became, on the marker
 * payMarkedBolt11 wrote for it, so getLnSendStatus can read that transaction
 * back later. Called with the payInvoiceV2 response, inside the send.
 *
 * Best effort and never throws: the money has already been handed to IBEX, so
 * a failure here must not change the send's answer. Its only cost is that the
 * outcome of this one send cannot be read back (the status reads as unknown).
 */
export const recordLnSendAttempt = async ({
  paymentRequest,
  senderWalletId,
  ibexTransactionId,
}: {
  paymentRequest: string
  senderWalletId: WalletId
  ibexTransactionId: unknown
}): Promise<void> => {
  try {
    if (typeof ibexTransactionId !== "string" || ibexTransactionId === "") return
    const paymentHash = readableHash(paymentRequest)
    if (!paymentHash) return

    const recorded = await recordLnSendTransaction({
      paymentHash,
      senderWalletId,
      ibexTransactionId,
    })
    if (recorded instanceof Error) {
      baseLogger.warn(
        { err: recorded, paymentHash, senderWalletId },
        "Could not note the IBEX transaction of a lightning send",
      )
    }
  } catch (err) {
    baseLogger.warn({ err, senderWalletId }, "recordLnSendAttempt threw")
  }
}

/**
 * What became of a Lightning invoice this wallet paid with
 * lnInvoicePaymentSend.
 *
 * The send call answers while IBEX is still routing, so a payment that later
 * times out or finds no route was only ever reported as pending. IBEX's
 * verdict is read back from IBEX here, on demand, instead of being taken from
 * a webhook body.
 *
 * What is read is the IBEX transaction the wallet's own latest send of this
 * invoice became (recordLnSendAttempt), and only if IBEX says that transaction
 * belongs to this wallet's account and carries this payment hash. So a caller
 * can only learn the outcome of a payment it made: an invoice somebody else
 * paid, or a send IBEX never accepted, has no transaction to read.
 *
 * Returns null when there is nothing to read: the wallet never sent the
 * invoice, IBEX refused the send outright (the caller was told "failed" by the
 * send itself and the marker was withdrawn), IBEX never answered the send with
 * a transaction, or the record is over 30 days old.
 *
 * Failure is only ever said on IBEX's word. A settled or failed outcome is
 * final, so it is stored and later reads do not reach IBEX.
 */
export const getLnSendStatus = async ({
  walletId,
  paymentRequest,
}: {
  walletId: WalletId
  paymentRequest: string
}): Promise<PaymentSendStatus | null | ApplicationError> => {
  const paymentHash = readableHash(paymentRequest)
  if (!paymentHash) return null

  const send = await findLnSend({ paymentHash, senderWalletId: walletId })
  if (send instanceof Error) return send
  if (!send?.ibexTransactionId) return null
  if (send.sendStatus === "success") return PaymentSendStatus.Success
  if (send.sendStatus === "failed") return PaymentSendStatus.Failure

  const { ibexTransactionId } = send
  const transaction = await Ibex.getTransactionDetails(
    ibexTransactionId as IbexTransactionId,
  )
  if (transaction instanceof IbexError) return transaction

  const payment = transaction.payment
  const sameAccount = transaction.accountId === walletId
  const sameHash =
    typeof payment?.hash === "string" &&
    payment.hash.toLowerCase() === paymentHash.toLowerCase()
  if (!sameAccount || !sameHash) {
    baseLogger.error(
      { ibexTransactionId, walletId, paymentHash, sameAccount, sameHash },
      "The IBEX transaction noted for a lightning send is not that send",
    )
    return null
  }

  const status = paymentSendStatusFromIbexTransactionPayment(payment)
  addAttributesToCurrentSpan({
    "lnSendStatus.ibexTransactionId": ibexTransactionId,
    "lnSendStatus.status": status.value,
    "lnSendStatus.ibexFailureId": String(payment?.failureId ?? ""),
  })

  if (status !== PaymentSendStatus.Pending) {
    const stored = await storeLnSendFinalStatus({
      paymentHash,
      senderWalletId: walletId,
      ibexTransactionId,
      sendStatus: status === PaymentSendStatus.Success ? "success" : "failed",
    })
    if (stored instanceof Error) {
      baseLogger.warn(
        { err: stored, paymentHash, walletId },
        "Could not store the final status of a lightning send",
      )
    }
  }
  return status
}
