import { getCallbackServiceConfig } from "@config"

import { AccountLevel, AccountValidator, effectiveAccountLevel } from "@domain/accounts"
import { effectiveApiKeyStatus } from "@domain/api-keys"
import { CallbackEventType } from "@domain/callback"
import { InternalTransferOrigin } from "@domain/payment-splits"

import { baseLogger } from "@services/logger"
import { WalletsRepository } from "@services/mongoose"
import { ApiKeysRepository } from "@services/mongoose/api-keys"
import { listInternalTransferInvoices } from "@services/mongoose/internal-transfer-invoices"
import { CallbackService } from "@services/svix"

type ReceiveEventType =
  | typeof CallbackEventType.ReceiveIntraledger
  | typeof CallbackEventType.ReceiveLightning

type Receive = { eventType: ReceiveEventType; isSplitPayout: boolean }

/**
 * Reads the transfer markers to tell who paid. Undefined when it was the account
 * itself: a cash wallet migration, or a move between its own wallets.
 *
 * A Flash user who pays a Lightning address is only marked after the payment, so
 * that receive can still read as a Lightning one here.
 */
const classifyReceive = async ({
  accountId,
  paymentHash,
}: {
  accountId: AccountId
  paymentHash: string
}): Promise<Receive | undefined> => {
  const markers = await listInternalTransferInvoices(paymentHash)
  if (markers instanceof Error) {
    baseLogger.warn(
      { err: markers, accountId, paymentHash },
      "receive callback: could not read the transfer markers; reported as Lightning",
    )
    return { eventType: CallbackEventType.ReceiveLightning, isSplitPayout: false }
  }
  if (markers.length === 0) {
    return { eventType: CallbackEventType.ReceiveLightning, isSplitPayout: false }
  }
  if (markers.some(({ origin }) => origin === InternalTransferOrigin.Cutover)) return

  const payers = await Promise.all(
    markers.map(async ({ senderWalletId }) => {
      if (!senderWalletId) return undefined
      const wallet = await WalletsRepository().findById(senderWalletId as WalletId)
      return wallet instanceof Error ? undefined : wallet.accountId
    }),
  )
  if (payers.every((payer) => payer === accountId)) return

  return {
    eventType: CallbackEventType.ReceiveIntraledger,
    isSplitPayout: markers.some(({ origin }) => origin === InternalTransferOrigin.Split),
  }
}

/**
 * Tells an account's own systems, through the callback endpoints it registered,
 * that it received a payment. Every verified level gets these: personal, pro and
 * business.
 *
 * Only for accounts that hold a working API key. Those are the accounts that
 * integrate with us; everyone else's payments are none of the callback
 * provider's business, and asking it "does this account have an endpoint?" on
 * every receive would tell it about them.
 *
 * Best effort: never throws and never returns an error, because the money has
 * already arrived. `paymentHash` makes a repeated call for one payment a no-op.
 */
export const notifyReceive = async ({
  account,
  eventType,
  txid,
  paymentHash,
  isSplitReceive = false,
}: {
  account: Account
  // Left out, it is worked out from the transfer markers.
  eventType?: ReceiveEventType
  txid: string | undefined
  paymentHash: string
  // The payment landed on the wallet's split receive account; what the wallet
  // keeps is paid in, and reported, separately.
  isSplitReceive?: boolean
}): Promise<void> => {
  try {
    if (AccountValidator(account).isActive() instanceof Error) return
    if (effectiveAccountLevel(account.level) < AccountLevel.One) return

    const apiKeys = await ApiKeysRepository().findByAccountId(account.id)
    if (apiKeys instanceof Error) {
      baseLogger.error(
        { err: apiKeys, accountId: account.id, paymentHash },
        "receive callback skipped: could not read the account's API keys",
      )
      return
    }
    if (!apiKeys.some((apiKey) => effectiveApiKeyStatus(apiKey) === "active")) return

    const receive = eventType
      ? { eventType, isSplitPayout: false }
      : await classifyReceive({ accountId: account.id, paymentHash })
    if (!receive) return

    const sent = await CallbackService(getCallbackServiceConfig()).sendMessage({
      accountUuid: account.uuid,
      eventType: receive.eventType,
      payload: {
        ...(txid ? { txid } : {}),
        paymentHash,
        ...(isSplitReceive || receive.isSplitPayout ? { split: "true" } : {}),
      },
      // Not the type: a marker written or read late can change it between two
      // deliveries of one payment.
      eventId: `receive.${paymentHash}`,
    })
    if (sent instanceof Error) {
      baseLogger.error(
        { err: sent, accountId: account.id, paymentHash },
        "receive callback failed",
      )
    }
  } catch (err) {
    baseLogger.error(
      { err, accountId: account.id, paymentHash },
      "receive callback failed",
    )
  }
}
