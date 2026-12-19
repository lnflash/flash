import { PaymentSendStatus, paymentHashFromBolt11 } from "@domain/bitcoin/lightning"
import { InternalTransferOrigin } from "@domain/payment-splits"

import Ibex from "@services/ibex/client"
import { IbexError } from "@services/ibex/errors"
import { paymentSendStatusFromIbexPaymentInfo } from "@services/ibex/payment-status"
import { hasInternalTransferInvoice } from "@services/mongoose/internal-transfer-invoices"
import { addAttributesToCurrentSpan } from "@services/tracing"

const PaymentHashRegex = /^[0-9a-f]{64}$/i
const HTTP_NOT_FOUND = 404

/**
 * What became of a Lightning invoice this wallet paid with
 * lnInvoicePaymentSend.
 *
 * The send call answers while IBEX is still routing, so a payment that later
 * times out or finds no route was only ever reported as pending. IBEX's
 * verdict is read back from IBEX here, on demand, instead of being taken from
 * a webhook body.
 *
 * Returns null when this wallet has no record of sending the invoice. The
 * record is the marker payMarkedBolt11 writes before every send. It is what
 * ties the read to the caller: IBEX's payment read names no account, so
 * without it any signed-in user could ask about any payment Flash ever made.
 * A send IBEX refused outright has its marker withdrawn and so reads as null
 * too; that caller was already told "failed" by the send itself. Markers last
 * 30 days.
 *
 * A payment IBEX does not know (404) is Pending, not Failure: the read can
 * race the send, and "failed" is only ever said on IBEX's word.
 */
export const getLnSendStatus = async ({
  walletId,
  paymentRequest,
}: {
  walletId: WalletId
  paymentRequest: string
}): Promise<PaymentSendStatus | null | ApplicationError> => {
  const paymentHash = paymentHashFromBolt11(paymentRequest)
  if (!paymentHash || !PaymentHashRegex.test(paymentHash)) return null

  const sent = await hasInternalTransferInvoice({
    paymentHash,
    senderWalletId: walletId,
    origin: InternalTransferOrigin.LnSend,
  })
  if (sent instanceof Error) return sent
  if (!sent) return null

  const payment = await Ibex.paymentFromHash(paymentHash)
  if (payment instanceof IbexError) {
    if (payment.httpCode === HTTP_NOT_FOUND) return PaymentSendStatus.Pending
    return payment
  }

  const status = paymentSendStatusFromIbexPaymentInfo(payment)
  addAttributesToCurrentSpan({
    "lnSendStatus.paymentHash": paymentHash,
    "lnSendStatus.status": status.value,
    "lnSendStatus.ibexStatusId": String(payment.statusId ?? payment.status?.id ?? ""),
    "lnSendStatus.ibexFailureId": String(payment.failureId ?? ""),
  })
  return status
}
