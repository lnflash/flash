import { InviteRepository } from "@services/mongoose/models/invite"
import {
  InviteStatus,
  InviteMethod,
  InviteRecord,
  INVITE_EXPIRY_HOURS,
  validateContactForMethod,
} from "@domain/invite"
import { AccountsRepository } from "@services/mongoose"
import { UnknownRepositoryError } from "@domain/errors"
import { ValidationError } from "@domain/shared"
import { checkPlainText } from "@app/accounts/check-plain-text"
import { checkedToAccountId } from "@domain/accounts"
import { buildInviteLink, sendInviteNotification } from "@services/notifications/invite"
import { generateInviteToken } from "@utils"

import { checkApiInvite } from "./check-api-invite"
import {
  checkApiInviteCreateRateLimit,
  checkInviteCreateRateLimit,
  checkInviteTargetRateLimit,
} from "./rate-limits"

export { getInviteById, listInvites, getMyReferralStats } from "./queries"
export { awardReferralRewardOnKycApproval } from "./award-referral-reward"

export const createInvite = async ({
  accountId,
  contact,
  method,
  apiKeyId,
}: {
  accountId: AccountId
  contact: string
  method: InviteMethod
  // Set when the request came with an API key.
  apiKeyId?: string
}) => {
  try {
    // Validate contact format
    const contactValidation = validateContactForMethod(contact, method)
    if (contactValidation instanceof ValidationError) {
      return contactValidation
    }
    // Before the text check, which strikes the account: a business passes on what
    // its own users typed. All that gets past this one is a phone number.
    const apiInvite = apiKeyId
      ? checkApiInvite({ accountId, contact, method })
      : undefined
    if (apiInvite instanceof Error) return apiInvite
    if (method === InviteMethod.LINK && !apiInvite) {
      return new ValidationError("Invalid invite method")
    }

    // The format check lets a tag through as an email name. The address goes into
    // messages and records that people open.
    const plain = checkPlainText(accountId, { contact })
    if (plain instanceof Error) return plain

    if (apiInvite) {
      const earlier = await findApiInviteToReturn({ accountId, contact })
      if (earlier) return toInvite(earlier)
    }

    // Get inviter account for username
    const accounts = AccountsRepository()
    const inviterAccountId = checkedToAccountId(accountId)
    if (inviterAccountId instanceof Error) return inviterAccountId

    const inviterAccount = await accounts.findById(inviterAccountId)
    if (inviterAccount instanceof Error) return inviterAccount

    // "A friend invited you" is no way for a business to reach someone.
    if (apiInvite && !inviterAccount.username) {
      return new ValidationError(
        "Set a username for this account first: the invite names it as the sender",
      )
    }

    // Check rate limits
    const dailyLimitCheck = apiInvite
      ? await checkApiInviteCreateRateLimit({
          accountId,
          dailyLimit: apiInvite.dailyLimit,
        })
      : await checkInviteCreateRateLimit(accountId)
    if (dailyLimitCheck instanceof Error) {
      return new ValidationError("Daily invite limit exceeded")
    }

    const targetLimitCheck = await checkInviteTargetRateLimit(contact)
    if (targetLimitCheck instanceof Error) {
      return new ValidationError(
        "This contact has already been invited by multiple users",
      )
    }

    // Check for duplicate invite
    const existingInvite = await InviteRepository.findOne({
      inviterId: accountId,
      contact,
      status: { $in: [InviteStatus.PENDING, InviteStatus.SENT] },
      // The status stays SENT after the invite runs out, so without this a
      // contact who missed the first one could never be invited again.
      expiresAt: { $gt: new Date() },
    })
    if (existingInvite) {
      return new ValidationError("This contact has already been invited")
    }

    // Generate secure token (20 bytes = 40 hex chars)
    const { token, tokenHash } = generateInviteToken()

    // Create invite
    const expiresAt = new Date()
    expiresAt.setHours(expiresAt.getHours() + INVITE_EXPIRY_HOURS)

    const invite = new InviteRepository({
      contact,
      method,
      tokenHash,
      inviterId: accountId,
      ...(apiKeyId ? { apiKeyId } : {}),
      ...(method === InviteMethod.LINK ? { linkToken: token } : {}),
      // Nothing to send for a link, so it is ready as soon as it is stored.
      status: method === InviteMethod.LINK ? InviteStatus.SENT : InviteStatus.PENDING,
      createdAt: new Date(),
      expiresAt,
    })

    await invite.save()
    if (method === InviteMethod.LINK) return toInvite(invite)

    // Send notification with username
    const senderName = inviterAccount.username || "A friend"
    const sent = await sendInviteNotification({
      method,
      contact,
      token,
      senderName,
    })

    // A failed send must not burn the invite: the PENDING/SENT duplicate check
    // above would otherwise block re-inviting this contact for 24h with no
    // retry path. Delete the doc so the user can simply try again.
    if (!sent) {
      await InviteRepository.deleteOne({ _id: invite._id })
      return new ValidationError("Failed to send invitation — please try again")
    }

    // Update status to SENT
    invite.status = InviteStatus.SENT
    await invite.save()

    return toInvite(invite)
  } catch (error) {
    return new UnknownRepositoryError(error)
  }
}

// Asking again for the same person returns the invite they already have, with the
// same link, and uses none of the daily limit. The id is the only way to the wallet
// to pay, so a business whose first request timed out must be able to get it back,
// also after the person has accepted.
const findApiInviteToReturn = ({
  accountId,
  contact,
}: {
  accountId: AccountId
  contact: string
}) =>
  InviteRepository.findOne({
    inviterId: accountId,
    contact,
    apiKeyId: { $exists: true },
    $or: [
      { status: InviteStatus.ACCEPTED },
      {
        // An open one is only of use with its link.
        method: InviteMethod.LINK,
        status: { $in: [InviteStatus.PENDING, InviteStatus.SENT] },
        expiresAt: { $gt: new Date() },
      },
    ],
  }).sort({ createdAt: -1 })

const toInvite = (invite: InviteRecord & { _id: { toString(): string } }) => ({
  id: invite._id.toString(),
  contact: invite.contact,
  method: invite.method,
  status: invite.status,
  createdAt: invite.createdAt,
  expiresAt: invite.expiresAt,
  link: invite.linkToken ? buildInviteLink(invite.linkToken) : undefined,
})
