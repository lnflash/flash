import { getCallbackServiceConfig } from "@config"

import { AccountLevel, AccountValidator, effectiveAccountLevel } from "@domain/accounts"
import { CallbackEventType } from "@domain/callback"

import { baseLogger } from "@services/logger"
import { ApiKeysRepository } from "@services/mongoose/api-keys"
import { CallbackService } from "@services/svix"

type ReceiveEventType =
  | typeof CallbackEventType.ReceiveIntraledger
  | typeof CallbackEventType.ReceiveLightning

/**
 * Tells an account's own systems, through the callback endpoints it registered,
 * that it received a payment. Every verified level gets these: personal, pro and
 * business.
 *
 * Only for accounts that hold an active API key. Those are the accounts that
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
}: {
  account: Account
  eventType: ReceiveEventType
  txid: string | undefined
  paymentHash: string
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
    if (apiKeys.length === 0) return

    const sent = await CallbackService(getCallbackServiceConfig()).sendMessage({
      accountUuid: account.uuid,
      eventType,
      payload: { ...(txid ? { txid } : {}), paymentHash },
      eventId: `${eventType}.${paymentHash}`,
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
