import type { LiveIbexPort } from "@app/usdt-send/live-send"
import { decodeInvoice } from "@domain/bitcoin/lightning"
import { InternalTransferOrigin } from "@domain/payment-splits"
import { WalletCurrency } from "@domain/shared"
import { USDTAmount } from "@domain/shared/MoneyAmount"
import { ibexDecimalUsdt, isPaymentHash } from "@domain/usdt-send/live"
import Ibex from "@services/ibex/client"
import { IbexError } from "@services/ibex/errors"
import { recordInternalTransferInvoice } from "@services/mongoose/internal-transfer-invoices"

/**
 * IBEX side of the live TEST pilot. Only calls the repo already makes:
 *   send-info: getCryptoSendRequirements + createCryptoSendInfo (as Bridge)
 *   fee:       getCryptoSendFeeEstimate(amount as an IBEX decimal; raw bytes
 *              to the contract-gated reader)
 *   invoices:  addInvoice / payInvoice / invoiceFromHash (as paySplitLeg)
 *   evidence:  getTransactionDetails, getAccountTransactions (as
 *              flash-counterparty; also the lost-dispatch recovery list),
 *              getCryptoSendTransaction (as the reader)
 *   dispatch:  sendCrypto
 * Nothing here retries a call that can move money.
 */

const IBEX_LIGHTNING_SEND = 2
const PAYER_SCAN_LIMIT = 50
const PAYER_MAX_DETAILS = 4

const usdt = (micro: bigint) => {
  const amount = USDTAmount.smallestUnits(micro.toString())
  if (amount instanceof Error) throw amount
  return amount
}

const unwrap = <T>(v: T | Error): T => {
  if (v instanceof Error) throw v
  return v
}

export const ibexLiveUsdtSendPort = (): LiveIbexPort => ({
  async createSendInfo({ name, address }) {
    const requirements = await Ibex.getCryptoSendRequirements({
      network: "ethereum",
      currencyId: USDTAmount.currencyId,
    })
    if (requirements instanceof Error) return requirements
    const info = await Ibex.createCryptoSendInfo({
      name,
      requirementsId: requirements.requirementsId,
      data: { address },
    })
    if (info instanceof Error) return info
    return typeof info?.id === "string" && info.id
      ? { id: info.id }
      : new Error("IBEX send-info without id")
  },

  feeEstimate: ({ sendInfoId, amountMicro }) =>
    Ibex.getCryptoSendFeeEstimate(sendInfoId, ibexDecimalUsdt(amountMicro)),

  async balanceMicro(accountId) {
    const details = await Ibex.getAccountDetails(
      accountId as IbexAccountId,
      WalletCurrency.Usdt,
    )
    if (details instanceof IbexError || !(details.balance instanceof USDTAmount))
      throw new Error("IBEX balance unavailable")
    // A pre-check only; IBEX's debit of the fixed invoice is the hold.
    return BigInt(details.balance.asSmallestUnits(0))
  },

  async mintInvoice({ accountId, amountMicro, memo }) {
    const resp = await Ibex.addInvoice({
      accountId: accountId as IbexAccountId,
      amount: usdt(amountMicro),
      memo,
    })
    if (resp instanceof Error) return resp
    const bolt11 = resp.invoice?.bolt11
    if (typeof bolt11 !== "string") return new Error("IBEX invoice without bolt11")
    // The hash of the bolt11 Flash will pay is authoritative (paySplitLeg).
    const decoded = decodeInvoice(bolt11)
    const hash = (decoded instanceof Error ? resp.invoice?.hash : decoded.paymentHash)
      ?.toString()
      .toLowerCase()
    if (!isPaymentHash(hash)) return new Error("IBEX invoice hash unreadable")
    // The issuer's invoice transaction (AddInvoice 201 `id`), re-read by id
    // before paying. Without it the pre-pay check refuses.
    const transactionId = typeof resp.id === "string" && resp.id ? resp.id : undefined
    return { hash, bolt11, ...(transactionId ? { transactionId } : {}) }
  },

  markInternal: ({ hash, senderWalletId, recipientWalletId }) =>
    recordInternalTransferInvoice({
      paymentHash: hash,
      senderWalletId,
      recipientWalletId,
      origin: InternalTransferOrigin.UsdtSend,
    }),

  async payInvoice({ fromAccountId, bolt11 }) {
    // No amount override: IBEX debits the fixed invoice amount.
    const resp = unwrap(
      await Ibex.payInvoice({
        accountId: fromAccountId as IbexAccountId,
        invoice: bolt11 as Bolt11,
      }),
    )
    return { transaction: (resp as { transaction?: unknown }).transaction }
  },

  async invoiceFromHash(hash) {
    const inv = await Ibex.invoiceFromHash(hash as PaymentHash)
    if (inv instanceof IbexError && inv.httpCode === 404) return null
    return unwrap(inv)
  },

  async transactionDetails(id) {
    const details = await Ibex.getTransactionDetails(id as IbexTransactionId)
    if (details instanceof IbexError && details.httpCode === 404) return null
    return unwrap(details)
  },

  async findPayerDebit({ accountId, hash }) {
    const rows = unwrap(
      await Ibex.getAccountTransactions({
        account_id: accountId,
        limit: PAYER_SCAN_LIMIT,
        page: 0,
        sort: "settledAt",
      } as Parameters<typeof Ibex.getAccountTransactions>[0]),
    )
    if (!Array.isArray(rows)) throw new Error("IBEX transaction list shape")
    const candidates = (
      rows as { id?: unknown; accountId?: unknown; transactionTypeId?: unknown }[]
    )
      .filter(
        (r) =>
          r.transactionTypeId === IBEX_LIGHTNING_SEND &&
          r.accountId === accountId &&
          typeof r.id === "string",
      )
      .slice(0, PAYER_MAX_DETAILS)
    for (const row of candidates) {
      const details = unwrap(
        await Ibex.getTransactionDetails(row.id as IbexTransactionId),
      )
      const payment = (details as { payment?: { hash?: unknown } }).payment
      if (typeof payment?.hash === "string" && payment.hash.toLowerCase() === hash)
        return details
    }
    return null
  },

  async sendCrypto({ fromAccountId, sendInfoId, amountMicro }) {
    // No documented refusal guarantees non-execution, so every error is
    // "unknown" and the send goes to UNCERTAIN (docs/usdt-send.md G2).
    const resp = await Ibex.sendCrypto({
      accountId: fromAccountId,
      cryptoSendInfosId: sendInfoId,
      amount: usdt(amountMicro).toIbex(),
    })
    if (resp instanceof Error) return { kind: "unknown", detail: resp.name }
    const id = resp?.transaction?.id
    return typeof id === "string" && id
      ? { kind: "accepted", transactionId: id }
      : { kind: "unknown", detail: "no_transaction_id" }
  },

  getCryptoSendTransaction: (id) =>
    Ibex.getCryptoSendTransaction(id) as Promise<unknown | undefined>,

  // The documented list only filters by account and pages by settledAt; the
  // caller treats every row as a hint and reads it back directly.
  async listAccountTransactions({ accountId, page, limit }) {
    return unwrap(
      await Ibex.getAccountTransactions({
        account_id: accountId,
        limit,
        page,
        sort: "settledAt",
      } as Parameters<typeof Ibex.getAccountTransactions>[0]),
    )
  },
})
