import { upgradeAccountFromDeviceToPhone } from "@app/accounts"
import { createAccountForDeviceAccount } from "@app/accounts/create-account"
import {
  notifySecurityEvent,
  SecurityNotificationKind,
} from "@app/notifications/send-security-notification"
import { getBalanceForWallet } from "@app/wallets"

import {
  EmailUnverifiedError,
  IdentifierNotFoundError,
} from "@domain/authentication/errors"

import {
  checkedToDeviceId,
  checkedToIdentityPassword,
  checkedToIdentityUsername,
  PhoneMetadataAuthorizer,
} from "@domain/users"
import {
  AuthWithEmailPasswordlessService,
  AuthWithPhonePasswordlessService,
  AuthWithUsernamePasswordDeviceIdService,
  IdentityRepository,
  PhoneAccountAlreadyExistsCannotUpgradeError,
  PhoneAccountAlreadyExistsNeedToSweepFundsError,
} from "@services/kratos"

import { notifyOpsEvent } from "@services/alerts/ops-events"
import { AccountsRepository, WalletsRepository } from "@services/mongoose"
import {
  addAttributesToCurrentSpan,
  recordExceptionInCurrentSpan,
} from "@services/tracing"

import { checkedToEmailCode } from "@domain/authentication"
import { isPhoneCodeValid, TwilioClient } from "@services/twilio"

import { IPMetadataAuthorizer } from "@domain/accounts-ips/ip-metadata-authorizer"

import { getAccountsOnboardConfig } from "@config"

import {
  CouldNotFindError,
  InactiveAccountError,
  UnauthorizedIPForOnboardingError,
  MissingIPMetadataError,
  InvalidIpMetadataError,
} from "@domain/errors"
import { isAccessEnded } from "@domain/accounts/primitives"
import {
  InvalidPhoneForOnboardingError,
  InvalidPhoneMetadataForOnboardingError,
} from "@domain/users/errors"
import { IpFetcher } from "@services/ipfetcher"

import { IpFetcherServiceError } from "@domain/ipfetcher"
import { ErrorLevel } from "@domain/shared"

import {
  checkFailedLoginAttemptPerIpLimits,
  checkFailedLoginAttemptPerLoginIdentifierLimits,
  rewardFailedLoginAttemptPerIpLimits,
  rewardFailedLoginAttemptPerLoginIdentifierLimits,
} from "./ratelimits"
import { refusePhoneReleasedByLockedAccount } from "./released-phone"

/**
 * A locked or closed account does not get a new session. Called on every login path for
 * an identity that already exists, BEFORE the session is created, so a lock
 * holds across logins and revoking a locked account's sessions is final.
 *
 * An identity with no account yet (signup in flight) passes, and so do the
 * other statuses: what they may do is decided per operation.
 */
const refuseLockedAccount = async (
  kratosUserId: UserId,
): Promise<true | ApplicationError> => {
  const account = await AccountsRepository().findByUserId(kratosUserId)
  if (account instanceof CouldNotFindError) return true
  if (account instanceof Error) return account
  if (isAccessEnded(account)) {
    addAttributesToCurrentSpan({ "login.refusedLockedAccount": true })
    // The REST login routes send an unmapped error's message to the caller, so
    // this one carries a sentence, not the account id.
    return new InactiveAccountError("Account is inactive.")
  }
  return true
}

// A sign-in to an account that already existed tells the account's other
// devices (see app/notifications/send-security-notification.ts). Off the login's
// path: the identity lookup and the send run after the answer is decided.
const notifyNewSignInForIdentifier = (identifier: string): void => {
  IdentityRepository()
    .getUserIdFromIdentifier(identifier)
    .then((userId) => {
      if (userId instanceof Error) return
      notifySecurityEvent({ userId, kind: SecurityNotificationKind.NewSignIn })
    })
    .catch(() => undefined)
}

/**
 * Same check for the login paths that know the identifier (email, device
 * username) but not yet the identity id. An identifier Kratos does not know is
 * a new user and passes.
 */
const refuseLockedAccountForIdentifier = async (
  identifier: string,
): Promise<true | ApplicationError> => {
  const userId = await IdentityRepository().getUserIdFromIdentifier(identifier)
  if (userId instanceof IdentifierNotFoundError) return true
  if (userId instanceof Error) return userId
  return refuseLockedAccount(userId)
}

export const loginWithPhoneToken = async ({
  phone,
  code,
  ip,
}: {
  phone: PhoneNumber
  code: PhoneCode
  ip: IpAddress
}): Promise<LoginWithPhoneResult | ApplicationError> => {
  {
    const limitOk = await checkFailedLoginAttemptPerIpLimits(ip)
    if (limitOk instanceof Error) return limitOk
  }

  {
    const limitOk = await checkFailedLoginAttemptPerLoginIdentifierLimits(phone)
    if (limitOk instanceof Error) return limitOk
  }

  // TODO:
  // add fibonachi on failed login
  // https://github.com/animir/node-rate-limiter-flexible/wiki/Overall-example#dynamic-block-duration

  const validCode = await isPhoneCodeValid({ phone, code })
  if (validCode instanceof Error) return validCode

  await rewardFailedLoginAttemptPerIpLimits(ip)
  await rewardFailedLoginAttemptPerLoginIdentifierLimits(phone)

  const authService = AuthWithPhonePasswordlessService()

  const identities = IdentityRepository()
  const userId = await identities.getUserIdFromIdentifier(phone)

  if (userId instanceof IdentifierNotFoundError) {
    // user is a new user
    // this branch exists because we currently make no difference between a registration and login
    addAttributesToCurrentSpan({ "login.newAccount": true })

    const notReleased = await refusePhoneReleasedByLockedAccount(phone)
    if (notReleased instanceof Error) return notReleased

    const phoneMetadata = await isAllowedToOnboard({ ip, phone })
    if (phoneMetadata instanceof Error) return phoneMetadata

    const kratosResult = await authService.createIdentityWithSession({
      phone,
      phoneMetadata,
    })
    if (kratosResult instanceof Error) return kratosResult

    return { authToken: kratosResult.authToken, totpRequired: false }
  }

  if (userId instanceof Error) return userId

  const notLocked = await refuseLockedAccount(userId)
  if (notLocked instanceof Error) return notLocked

  const kratosResult = await authService.loginToken({ phone })
  if (kratosResult instanceof Error) return kratosResult
  notifySecurityEvent({ userId, kind: SecurityNotificationKind.NewSignIn })

  // if kratosUserId is not returned, it means that 2fa is required
  const totpRequired = !kratosResult.kratosUserId

  return { authToken: kratosResult.authToken, totpRequired }
}

export const loginWithPhoneCookie = async ({
  phone,
  code,
  ip,
}: {
  phone: PhoneNumber
  code: PhoneCode
  ip: IpAddress
}): Promise<LoginWithPhoneCookieSchemaResponse | ApplicationError> => {
  {
    const limitOk = await checkFailedLoginAttemptPerIpLimits(ip)
    if (limitOk instanceof Error) return limitOk
  }

  {
    const limitOk = await checkFailedLoginAttemptPerLoginIdentifierLimits(phone)
    if (limitOk instanceof Error) return limitOk
  }

  // TODO:
  // add fibonachi on failed login
  // https://github.com/animir/node-rate-limiter-flexible/wiki/Overall-example#dynamic-block-duration

  const validCode = await isPhoneCodeValid({ phone, code })
  if (validCode instanceof Error) return validCode

  await Promise.all([
    rewardFailedLoginAttemptPerIpLimits(ip),
    rewardFailedLoginAttemptPerLoginIdentifierLimits(phone),
  ])

  const authService = AuthWithPhonePasswordlessService()

  const identities = IdentityRepository()
  const userId = await identities.getUserIdFromIdentifier(phone)

  if (userId instanceof IdentifierNotFoundError) {
    // user is a new user
    // this branch exists because we currently make no difference between a registration and login
    addAttributesToCurrentSpan({ "login.newAccount": true })

    const notReleased = await refusePhoneReleasedByLockedAccount(phone)
    if (notReleased instanceof Error) return notReleased

    const kratosResult = await authService.createIdentityWithCookie({ phone })
    if (kratosResult instanceof Error) return kratosResult

    return kratosResult
  }

  if (userId instanceof Error) return userId

  const notLocked = await refuseLockedAccount(userId)
  if (notLocked instanceof Error) return notLocked

  const kratosResult = await authService.loginCookie({ phone })
  if (kratosResult instanceof Error) return kratosResult
  notifySecurityEvent({ userId, kind: SecurityNotificationKind.NewSignIn })
  return kratosResult
}

export const loginWithEmailToken = async ({
  emailFlowId,
  code: codeRaw,
  ip,
}: {
  emailFlowId: EmailFlowId
  code: EmailCode
  ip: IpAddress
}): Promise<LoginWithEmailResult | ApplicationError> => {
  {
    const limitOk = await checkFailedLoginAttemptPerIpLimits(ip)
    if (limitOk instanceof Error) return limitOk
  }

  const code = checkedToEmailCode(codeRaw)
  if (code instanceof Error) return code

  const authServiceEmail = AuthWithEmailPasswordlessService()

  const validateCodeRes = await authServiceEmail.validateCode({
    code,
    emailFlowId,
  })
  if (validateCodeRes instanceof Error) return validateCodeRes

  const email = validateCodeRes.email
  const totpRequired = validateCodeRes.totpRequired

  const isEmailVerified = await authServiceEmail.isEmailVerified({ email })
  if (isEmailVerified instanceof Error) return isEmailVerified
  if (isEmailVerified === false) return new EmailUnverifiedError()

  await rewardFailedLoginAttemptPerIpLimits(ip)

  const notLocked = await refuseLockedAccountForIdentifier(email)
  if (notLocked instanceof Error) return notLocked

  const res = await authServiceEmail.loginToken({ email })
  if (res instanceof Error) return res
  notifyNewSignInForIdentifier(email)
  return { authToken: res.authToken, totpRequired }
}

export const loginWithEmailCookie = async ({
  emailFlowId,
  code: codeRaw,
  ip,
}: {
  emailFlowId: EmailFlowId
  code: EmailCode
  ip: IpAddress
}): Promise<LoginWithEmailCookieResult | ApplicationError> => {
  {
    const limitOk = await checkFailedLoginAttemptPerIpLimits(ip)
    if (limitOk instanceof Error) return limitOk
  }

  const code = checkedToEmailCode(codeRaw)
  if (code instanceof Error) return code

  const authServiceEmail = AuthWithEmailPasswordlessService()

  const validateCodeRes = await authServiceEmail.validateCode({
    code,
    emailFlowId,
  })
  if (validateCodeRes instanceof Error) return validateCodeRes

  const email = validateCodeRes.email
  const totpRequired = validateCodeRes.totpRequired

  const isEmailVerified = await authServiceEmail.isEmailVerified({ email })
  if (isEmailVerified instanceof Error) return isEmailVerified
  if (isEmailVerified === false) return new EmailUnverifiedError()

  await rewardFailedLoginAttemptPerIpLimits(ip)

  const notLocked = await refuseLockedAccountForIdentifier(email)
  if (notLocked instanceof Error) return notLocked

  const kratosResult = await authServiceEmail.loginCookie({ email })
  if (kratosResult instanceof Error) return kratosResult
  notifyNewSignInForIdentifier(email)
  return { ...kratosResult, totpRequired }
}

export const loginDeviceUpgradeWithPhone = async ({
  phone,
  code,
  ip,
  account,
}: {
  phone: PhoneNumber
  code: PhoneCode
  ip: IpAddress
  account: Account
}): Promise<LoginDeviceUpgradeWithPhoneResult | ApplicationError> => {
  const notifyUpgradeFailed = (
    phase: string,
    error: Error,
    meta?: Record<string, string>,
  ) =>
    notifyOpsEvent({
      flow: "verification",
      phase,
      status: "failed",
      accountId: account.id,
      userId: account.kratosUserId,
      phone,
      error: error.constructor.name,
      meta,
    })

  {
    const limitOk = await checkFailedLoginAttemptPerIpLimits(ip)
    if (limitOk instanceof Error) return limitOk
  }
  {
    const limitOk = await checkFailedLoginAttemptPerLoginIdentifierLimits(phone)
    if (limitOk instanceof Error) return limitOk
  }

  const validCode = await isPhoneCodeValid({ phone, code })
  if (validCode instanceof Error) {
    notifyUpgradeFailed("upgrade-failed", validCode)
    return validCode
  }

  await rewardFailedLoginAttemptPerIpLimits(ip)
  await rewardFailedLoginAttemptPerLoginIdentifierLimits(phone)

  const identities = IdentityRepository()
  const userId = await identities.getUserIdFromIdentifier(phone)

  // Happy Path - phone account does not exist
  if (userId instanceof IdentifierNotFoundError) {
    // a. create kratos account
    // b. and c. migrate account/user collection in mongo via kratos/registration webhook

    const notReleased = await refusePhoneReleasedByLockedAccount(phone)
    if (notReleased instanceof Error) {
      notifyUpgradeFailed("upgrade-failed", notReleased)
      return notReleased
    }

    // check if account is upgradeable
    const phoneMetadata = await isAllowedToOnboard({ ip, phone })
    if (phoneMetadata instanceof Error) {
      notifyUpgradeFailed("upgrade-failed", phoneMetadata)
      return phoneMetadata
    }

    const success = await AuthWithUsernamePasswordDeviceIdService().upgradeToPhoneSchema({
      phone,
      userId: account.kratosUserId,
    })
    if (success instanceof Error) {
      notifyUpgradeFailed("upgrade-failed", success)
      return success
    }

    const res = await upgradeAccountFromDeviceToPhone({
      userId: account.kratosUserId,
      phone,
      phoneMetadata,
    })
    if (res instanceof Error) {
      notifyUpgradeFailed("upgrade-failed", res)
      return res
    }
    return { success }
  }

  // Complex path - Phone account already exists
  // is there still txns left over on the device account?
  const deviceWallets = await WalletsRepository().listByAccountId(account.id)
  if (deviceWallets instanceof Error) return deviceWallets
  let deviceAccountHasBalance = false
  for (const wallet of deviceWallets) {
    const balance = await getBalanceForWallet({
      walletId: wallet.id,
      currency: wallet.currency,
    })
    if (balance instanceof Error) return balance
    if (!balance.isZero()) {
      deviceAccountHasBalance = true
    }
  }
  if (deviceAccountHasBalance) {
    addAttributesToCurrentSpan({
      "login.upgrade.collisionRejected": true,
      "login.upgrade.collisionHasDeviceBalance": true,
    })
    const sweepError = new PhoneAccountAlreadyExistsNeedToSweepFundsError()
    notifyUpgradeFailed("upgrade-collision", sweepError, { deviceHasBalance: "true" })
    return sweepError
  }

  addAttributesToCurrentSpan({
    "login.upgrade.collisionRejected": true,
    "login.upgrade.collisionHasDeviceBalance": false,
  })

  const collisionError = new PhoneAccountAlreadyExistsCannotUpgradeError()
  notifyUpgradeFailed("upgrade-collision", collisionError, { deviceHasBalance: "false" })
  return collisionError
}

export const loginWithDevice = async ({
  username: usernameRaw,
  password: passwordRaw,
  ip,
  deviceId: deviceIdRaw,
}: {
  ip: IpAddress
  username: string
  password: string
  deviceId: string
}): Promise<AuthToken | ApplicationError> => {
  {
    const limitOk = await checkFailedLoginAttemptPerIpLimits(ip)
    if (limitOk instanceof Error) return limitOk
  }

  // add check on property from jwt, like expiry

  const deviceId = checkedToDeviceId(deviceIdRaw)
  if (deviceId instanceof Error) return deviceId

  const username = checkedToIdentityUsername(usernameRaw)
  if (username instanceof Error) return username

  const password = checkedToIdentityPassword(passwordRaw)
  if (password instanceof Error) return password

  const { ipMetadataValidationSettings } = getAccountsOnboardConfig()

  if (ipMetadataValidationSettings.enabled) {
    const ipFetcherInfo = await IpFetcher().fetchIPInfo(ip)

    if (ipFetcherInfo instanceof IpFetcherServiceError) {
      recordExceptionInCurrentSpan({
        error: ipFetcherInfo,
        level: ErrorLevel.Critical,
        attributes: { ip },
      })
      return ipFetcherInfo
    }

    const authorizedIPMetadata = IPMetadataAuthorizer(
      ipMetadataValidationSettings,
    ).authorize(ipFetcherInfo)

    if (authorizedIPMetadata instanceof Error) {
      if (authorizedIPMetadata instanceof MissingIPMetadataError)
        return new InvalidIpMetadataError(authorizedIPMetadata)

      return new UnauthorizedIPForOnboardingError(authorizedIPMetadata)
    }
  }

  const notLocked = await refuseLockedAccountForIdentifier(username)
  if (notLocked instanceof Error) return notLocked

  const authService = AuthWithUsernamePasswordDeviceIdService()
  const res = await authService.createIdentityWithSession({
    username,
    password,
  })
  if (res instanceof Error) return res

  if (res.newEntity) {
    const account = await createAccountForDeviceAccount({
      userId: res.kratosUserId,
      deviceId,
    })
    if (account instanceof Error) return account
  }

  return res.authToken
}

const isAllowedToOnboard = async ({
  ip,
  phone,
}: {
  ip: IpAddress
  phone: PhoneNumber
}): Promise<PhoneMetadata | undefined | DomainError> => {
  const { phoneMetadataValidationSettings, ipMetadataValidationSettings } =
    getAccountsOnboardConfig()

  addAttributesToCurrentSpan({
    "login.phoneMetadataValidation": phoneMetadataValidationSettings.enabled,
  })
  addAttributesToCurrentSpan({
    "login.ipMetadataValidation": ipMetadataValidationSettings.enabled,
  })

  if (ipMetadataValidationSettings.enabled) {
    const ipFetcherInfo = await IpFetcher().fetchIPInfo(ip)

    if (ipFetcherInfo instanceof IpFetcherServiceError) {
      recordExceptionInCurrentSpan({
        error: ipFetcherInfo,
        level: ErrorLevel.Critical,
        attributes: { ip },
      })
      return ipFetcherInfo
    }

    addAttributesToCurrentSpan({
      "login.ipFetcherInfo": JSON.stringify(ipFetcherInfo),
    })

    const authorizedIPMetadata = IPMetadataAuthorizer(
      ipMetadataValidationSettings,
    ).authorize(ipFetcherInfo)

    if (authorizedIPMetadata instanceof Error) {
      if (authorizedIPMetadata instanceof MissingIPMetadataError)
        return new InvalidIpMetadataError(authorizedIPMetadata)

      return new UnauthorizedIPForOnboardingError(authorizedIPMetadata)
    }
  }

  const newPhoneMetadata = await TwilioClient().getCarrier(phone)
  if (newPhoneMetadata instanceof Error) {
    if (!phoneMetadataValidationSettings.enabled) {
      return undefined
    }

    return new InvalidPhoneMetadataForOnboardingError()
  }

  const phoneMetadata = newPhoneMetadata

  if (phoneMetadataValidationSettings.enabled) {
    const authorizedPhoneMetadata = PhoneMetadataAuthorizer(
      phoneMetadataValidationSettings,
    ).authorize(phoneMetadata)

    addAttributesToCurrentSpan({
      "login.phoneMetadata": JSON.stringify(phoneMetadata),
    })

    if (authorizedPhoneMetadata instanceof Error) {
      return new InvalidPhoneForOnboardingError(authorizedPhoneMetadata.name)
    }
  }

  return phoneMetadata
}
