import { resolveCashWalletPresentationForAccount } from "@app/cash-wallet-cutover"
import type { CashWalletClientCapabilities } from "@app/cash-wallet-cutover/client-capability"

import { AccountValidator } from "@domain/accounts"
import { CouldNotFindError, UnknownRepositoryError } from "@domain/errors"
import { InviteRecord, InviteStatus } from "@domain/invite"

import { baseLogger } from "@services/logger"
import { AccountsRepository } from "@services/mongoose"
import { InviteRepository } from "@services/mongoose/models/invite"
import { isValidObjectId } from "@services/mongoose/utils"

// Not exported from @app/invite: it needs the wallet code, and with it the IBEX
// client, which the rest of the invite code stays clear of.

type ApiInvite = Pick<
  InviteRecord,
  "contact" | "method" | "status" | "createdAt" | "expiresAt"
> & {
  id: string
  walletId: WalletId | undefined
}

/**
 * One invite this account sent with an API key, for that account only.
 *
 * All it says about the invited person is that they accepted, and the wallet to
 * pay them on. Not their username, level or anything else on their account.
 */
export const getApiInvite = async ({
  inviterId,
  inviteId,
  client,
}: {
  inviterId: AccountId
  inviteId: string
  client: CashWalletClientCapabilities
}): Promise<ApiInvite | ApplicationError> => {
  if (!isValidObjectId(inviteId)) return new CouldNotFindError("Invite not found")

  try {
    const invite = await InviteRepository.findOne({
      _id: inviteId,
      inviterId,
      apiKeyId: { $exists: true },
    })
    if (!invite) return new CouldNotFindError("Invite not found")

    // The stored status only turns EXPIRED when someone tries a late invite.
    const isExpired =
      invite.status !== InviteStatus.ACCEPTED && invite.expiresAt <= new Date()

    return {
      id: invite._id.toString(),
      contact: invite.contact,
      method: invite.method,
      status: isExpired ? InviteStatus.EXPIRED : invite.status,
      createdAt: invite.createdAt,
      expiresAt: invite.expiresAt,
      walletId:
        invite.status === InviteStatus.ACCEPTED && invite.redeemedById
          ? await payableWalletId(invite.redeemedById.toString() as AccountId, client)
          : undefined,
    }
  } catch (err) {
    return new UnknownRepositoryError(err)
  }
}

const payableWalletId = async (
  accountId: AccountId,
  client: CashWalletClientCapabilities,
): Promise<WalletId | undefined> => {
  const account = await AccountsRepository().findById(accountId)
  if (account instanceof Error) {
    baseLogger.error({ err: account, accountId }, "api invite: no account to pay")
    return undefined
  }
  if (AccountValidator(account).isActive() instanceof Error) return undefined

  const presentation = await resolveCashWalletPresentationForAccount({ account, client })
  if (presentation instanceof Error) {
    baseLogger.error({ err: presentation, accountId }, "api invite: no wallet to pay")
    return undefined
  }
  return presentation.defaultWalletId
}
