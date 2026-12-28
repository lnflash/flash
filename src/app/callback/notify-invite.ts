import { getCallbackServiceConfig } from "@config"

import { AccountValidator } from "@domain/accounts"
import { CallbackEventType } from "@domain/callback"

import { baseLogger } from "@services/logger"
import { AccountsRepository } from "@services/mongoose"
import { CallbackService } from "@services/svix"

/**
 * Tells an account's own systems that a person it invited with an API key has an
 * account that can be paid.
 *
 * "Verified" here is the phone number: that is what opens an account at level 1,
 * with a wallet. `verification` says so in the event, because it is not an
 * identity check and must not be read as one.
 *
 * Carries the invite's id and nothing about the person. The wallet to pay is read
 * back through the API, so a forged event can't redirect a payment.
 *
 * Best effort: never throws and never returns an error.
 */
export const notifyInviteAccountVerified = async ({
  inviteId,
  inviterAccountId,
}: {
  inviteId: string
  inviterAccountId: AccountId
}): Promise<void> => {
  try {
    const inviter = await AccountsRepository().findById(inviterAccountId)
    if (inviter instanceof Error) {
      baseLogger.error(
        { err: inviter, inviteId },
        "invite callback skipped: could not read the inviting account",
      )
      return
    }
    if (AccountValidator(inviter).isActive() instanceof Error) return

    const sent = await CallbackService(getCallbackServiceConfig()).sendMessage({
      accountUuid: inviter.uuid,
      eventType: CallbackEventType.InviteAccountVerified,
      payload: { inviteId, verification: "phone" },
      eventId: `${CallbackEventType.InviteAccountVerified}.${inviteId}`,
    })
    if (sent instanceof Error) {
      baseLogger.error({ err: sent, inviteId }, "invite callback failed")
    }
  } catch (err) {
    baseLogger.error({ err, inviteId }, "invite callback failed")
  }
}
