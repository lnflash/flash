import { PaymentSendStatus, paymentHashFromBolt11 } from "@domain/bitcoin/lightning"

import Ibex from "@services/ibex/client"
import { IbexError } from "@services/ibex/errors"
import {
  IbexPaymentStatusResponse,
  paymentSendStatusFromIbex,
  paymentSendStatusFromIbexTransactionPayment,
} from "@services/ibex/payment-status"
import { baseLogger } from "@services/logger"
import {
  closeLnSendAttempt,
  findLnSend,
  markLnSendAnsweredPending,
  markLnSendSettled,
  noteLnSendRead,
  openLnSendAttempt,
} from "@services/mongoose/internal-transfer-invoices"
import { addAttributesToCurrentSpan } from "@services/tracing"

import { isDefinitivePaymentRejection } from "./mark-outgoing-invoice"

const PaymentHashRegex = /^[0-9a-f]{64}$/i

// More attempts on one invoice than this and the outcome is not read back:
// each read asks IBEX once per attempt.
export const MAX_READABLE_ATTEMPTS = 5

// A pending or failed answer is reused for this long, so a polling client
// reaches IBEX at most once per window per invoice.
export const LN_SEND_READ_REUSE_MS = 3_000

// A send that answered pending is first re-read for its outcome push this long
// after the answer (app/payments/notify-ln-send-outcomes.ts).
export const LN_SEND_OUTCOME_FIRST_CHECK_MS = 60 * 1000

const readableHash = (paymentRequest: string): string | undefined => {
  const paymentHash = paymentHashFromBolt11(paymentRequest)
  return paymentHash && PaymentHashRegex.test(paymentHash) ? paymentHash : undefined
}

// The bookkeeping around a send is best effort and must never throw or change
// the send's answer: a failure only means this send's outcome cannot be read
// back (the status reads as unknown, or stays on the cautious side).
const quietly = async (
  what: string,
  context: Record<string, unknown>,
  work: () => Promise<unknown>,
): Promise<void> => {
  try {
    const result = await work()
    if (result instanceof Error) {
      baseLogger.warn({ err: result, ...context }, `ln-send status: could not ${what}`)
    }
  } catch (err) {
    baseLogger.warn({ err, ...context }, `ln-send status: could not ${what}`)
  }
}

/**
 * Runs `pay` (one payInvoiceV2 call) and keeps, on the marker payMarkedBolt11
 * wrote for the send, what getLnSendStatus needs to read its outcome back
 * later. Call it inside payMarkedBolt11's `pay`, so the marker exists.
 *
 * An attempt is opened before IBEX is asked and closed by IBEX's answer: with
 * the transaction the payment became, or with nothing when IBEX refused the
 * payment outright. When IBEX gives neither (a timeout, a 5xx) the attempt
 * stays open for good: its outcome is unknown, and an open attempt is what
 * stops the invoice ever being reported as failed on the strength of an
 * earlier attempt.
 *
 * Returns exactly what `pay` returned.
 */
export const trackLnSend = async <
  T extends { transaction?: { id?: unknown } | null } | IbexError,
>({
  paymentRequest,
  senderWalletId,
  pay,
}: {
  paymentRequest: string
  senderWalletId: WalletId
  pay: () => Promise<T>
}): Promise<T> => {
  const paymentHash = readableHash(paymentRequest)
  if (!paymentHash) return pay()

  const key = { paymentHash, senderWalletId }
  await quietly("open an attempt", key, () => openLnSendAttempt(key))

  const response = await pay()

  if (response instanceof IbexError) {
    if (isDefinitivePaymentRejection(response)) {
      await quietly("close a refused attempt", key, () => closeLnSendAttempt(key))
    }
    return response
  }

  const ibexTransactionId = response.transaction?.id
  if (typeof ibexTransactionId === "string" && ibexTransactionId !== "") {
    await quietly("close an attempt", key, () =>
      closeLnSendAttempt({ ...key, ibexTransactionId }),
    )
    // The user was told "pending" (anything short of a settled or failed
    // payment reads that way): tell them later how it ended.
    const answered = paymentSendStatusFromIbex(response as IbexPaymentStatusResponse)
    if (
      answered !== PaymentSendStatus.Success &&
      answered !== PaymentSendStatus.Failure
    ) {
      const at = new Date()
      await quietly("mark a pending answer", key, () =>
        markLnSendAnsweredPending(key, {
          at,
          checkAfter: new Date(at.getTime() + LN_SEND_OUTCOME_FIRST_CHECK_MS),
        }),
      )
    }
  }
  return response
}

/**
 * What became of a Lightning invoice this wallet paid with
 * lnInvoicePaymentSend or lnNoAmountUsdInvoicePaymentSend.
 *
 * The send call answers while IBEX is still routing, so a payment that later
 * times out or finds no route was only ever reported as pending. IBEX's
 * verdict is read back from IBEX here, on demand, instead of being taken from
 * a webhook body.
 *
 * What is read are the IBEX transactions the wallet's own sends of this
 * invoice became (trackLnSend), and each only if IBEX says it belongs to this
 * wallet's account and carries this payment hash. So a caller can only learn
 * the outcome of a payment it made: an invoice somebody else paid, or a send
 * IBEX never accepted, has no transaction to read.
 *
 *  - Success: one of the transactions settled. Final, and stored.
 *  - Pending: none settled and at least one is still in flight.
 *  - Failure: IBEX reports every transaction failed AND no attempt is open.
 *    "Failed" sends the user back to pay again, so it is only said when every
 *    attempt this wallet made is accounted for and IBEX failed each one.
 *  - null (unknown): nothing to read. The wallet never sent the invoice; IBEX
 *    refused the only send outright (the caller was told "failed" by the send
 *    itself and the marker was withdrawn); an attempt got no usable answer
 *    from IBEX; there are more attempts than are read back; or the record is
 *    over 30 days old.
 */
export const getLnSendStatus = async ({
  walletId,
  paymentRequest,
  now = new Date(),
}: {
  walletId: WalletId
  paymentRequest: string
  now?: Date
}): Promise<PaymentSendStatus | null | ApplicationError> => {
  const paymentHash = readableHash(paymentRequest)
  if (!paymentHash) return null
  return getLnSendStatusByHash({ walletId, paymentHash, now })
}

/** getLnSendStatus for a caller that holds the hash (the outcome loop). */
export const getLnSendStatusByHash = async ({
  walletId,
  paymentHash,
  now = new Date(),
}: {
  walletId: WalletId
  paymentHash: string
  now?: Date
}): Promise<PaymentSendStatus | null | ApplicationError> => {
  if (!PaymentHashRegex.test(paymentHash)) return null
  const key = { paymentHash, senderWalletId: walletId }

  const send = await findLnSend(key)
  if (send instanceof Error) return send
  if (!send) return null
  if (send.settled) return PaymentSendStatus.Success

  const { ibexTransactionIds, openAttempts } = send
  if (ibexTransactionIds.length === 0) return null
  if (ibexTransactionIds.length > MAX_READABLE_ATTEMPTS) return null

  if (send.lastRead) {
    const age = now.getTime() - send.lastRead.at.getTime()
    if (age >= 0 && age < LN_SEND_READ_REUSE_MS) {
      return send.lastRead.status === "failed"
        ? PaymentSendStatus.Failure
        : PaymentSendStatus.Pending
    }
  }

  let anyPending = false
  for (const ibexTransactionId of ibexTransactionIds) {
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
        "ln-send status: the IBEX transaction noted for a send is not that send",
      )
      return null
    }

    const status = paymentSendStatusFromIbexTransactionPayment(payment)
    if (status === PaymentSendStatus.Success) {
      await quietly("store a settled send", key, () => markLnSendSettled(key))
      addAttributesToCurrentSpan({ "lnSendStatus.status": status.value })
      return status
    }
    if (status !== PaymentSendStatus.Failure) anyPending = true
  }

  // Every transaction failed, but an attempt IBEX never answered may still
  // have paid: that is not a failure this read can vouch for.
  if (!anyPending && openAttempts > 0) return null

  const status = anyPending ? PaymentSendStatus.Pending : PaymentSendStatus.Failure
  addAttributesToCurrentSpan({
    "lnSendStatus.status": status.value,
    "lnSendStatus.attempts": ibexTransactionIds.length,
  })
  await quietly("note a read", key, () =>
    noteLnSendRead({
      ...key,
      status: anyPending ? "pending" : "failed",
      at: now,
      readFrom: { ibexTransactionIds, openAttempts },
    }),
  )
  return status
}
