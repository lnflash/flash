import {
  notifySecurityEvent,
  SecurityNotificationKind,
} from "@app/notifications/send-security-notification"
import { AbuseStrikeReasons, recordAbuseStrike } from "@app/accounts/record-abuse-strike"
import { getBlockedEmailDomains } from "@config"
import { AccountAlreadyHasEmailError } from "@domain/authentication/errors"
import { ValidationError } from "@domain/shared"
import { isEmailAtDomain } from "@domain/users"
import { notifyOpsEvent } from "@services/alerts/ops-events"
import { AuthWithEmailPasswordlessService } from "@services/kratos"
import { baseLogger } from "@services/logger"
import { AccountsRepository, UsersRepository } from "@services/mongoose"

export const addEmailToIdentity = async ({
  email,
  userId,
}: {
  email: EmailAddress
  userId: UserId
}): Promise<AddEmailToIdentityResult | KratosError> => {
  // Before Kratos stores the address or mails a code to it.
  if (isEmailAtDomain(email, getBlockedEmailDomains())) {
    const account = await AccountsRepository().findByUserId(userId)
    if (account instanceof Error) return account
    await recordAbuseStrike({
      accountId: account.id,
      reason: AbuseStrikeReasons.blockedEmailDomain,
    })
    return new ValidationError("This email provider is not accepted.")
  }

  const authServiceEmail = AuthWithEmailPasswordlessService()

  const hasEmail = await authServiceEmail.hasEmail({ kratosUserId: userId })
  if (hasEmail instanceof Error) return hasEmail
  if (hasEmail) return new AccountAlreadyHasEmailError()

  const res = await authServiceEmail.addUnverifiedEmailToIdentity({
    email,
    kratosUserId: userId,
  })
  if (res instanceof Error) return res

  const emailRegistrationId = await authServiceEmail.sendEmailWithCode({ email })
  if (emailRegistrationId instanceof Error) return emailRegistrationId

  notifyOpsEvent({
    flow: "verification",
    phase: "otp-sent",
    status: "pending",
    userId,
    email,
  })

  const user = await UsersRepository().findById(userId)
  if (user instanceof Error) return user

  return { emailRegistrationId, me: user }
}

export const verifyEmail = async ({
  emailRegistrationId,
  code,
}: {
  emailRegistrationId: EmailRegistrationId
  code: EmailCode
}): Promise<User | KratosError | RepositoryError> => {
  baseLogger.info({ emailRegistrationId }, "RequestVerifyEmail called")

  const notifyFailed = (error: Error) =>
    notifyOpsEvent({
      flow: "verification",
      phase: "otp-failed",
      status: "failed",
      error: error.constructor.name,
      meta: { emailFlowId: emailRegistrationId },
    })

  const authServiceEmail = AuthWithEmailPasswordlessService()
  const res = await authServiceEmail.validateCode({
    code,
    emailFlowId: emailRegistrationId,
  })
  if (res instanceof Error) {
    notifyFailed(res)
    return res
  }

  const user = await UsersRepository().findById(res.kratosUserId)
  if (user instanceof Error) {
    notifyFailed(user)
    return user
  }

  notifyOpsEvent({
    flow: "verification",
    phase: "otp-verified",
    status: "success",
    userId: res.kratosUserId,
    email: res.email,
    meta: { emailFlowId: emailRegistrationId },
  })
  notifySecurityEvent({
    userId: res.kratosUserId,
    kind: SecurityNotificationKind.EmailAdded,
  })

  return user
}

export const removeEmail = async ({
  userId,
}: {
  userId: UserId
}): Promise<User | KratosError> => {
  const authServiceEmail = AuthWithEmailPasswordlessService()
  const email = await authServiceEmail.removeEmailFromIdentity({ kratosUserId: userId })
  if (email instanceof Error) return email

  const user = await UsersRepository().findById(userId)
  if (user instanceof Error) return user

  const deletedEmails = [...(user.deletedEmails ?? [])]
  deletedEmails.push(email)

  const updatedUser = await UsersRepository().update({
    ...user,
    deletedEmails,
  })
  if (updatedUser instanceof Error) return updatedUser

  notifySecurityEvent({ userId, kind: SecurityNotificationKind.EmailRemoved })
  return user
}
