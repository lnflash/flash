import { baseLogger } from "@services/logger"

/**
 * Security alerts: something changed how this account is reached or signed
 * into. They go out under the Security category, which the user's settings
 * cannot mute, to every device the account had registered when the change
 * happened. A device that signs in registers its token only after the login,
 * so a "new sign-in" lands on the user's other devices, not the new one.
 *
 * The body never names the new phone number, email or device: a lock screen is
 * readable by whoever holds the phone, and the point is to reach the owner.
 */
export const SecurityNotificationKind = {
  NewSignIn: "newSignIn",
  PhoneAdded: "phoneAdded",
  PhoneRemoved: "phoneRemoved",
  EmailAdded: "emailAdded",
  EmailRemoved: "emailRemoved",
  TotpEnabled: "totpEnabled",
  TotpDisabled: "totpDisabled",
  AccountLocked: "accountLocked",
  AccountUnlocked: "accountUnlocked",
} as const

export type SecurityNotificationKind =
  (typeof SecurityNotificationKind)[keyof typeof SecurityNotificationKind]

// The `type` the app routes on: security_new_sign_in, security_phone_added, ...
const dataTypeFor = (kind: SecurityNotificationKind): string =>
  `security_${kind.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`)}`

const sendSecurityNotification = async ({
  userId,
  kind,
}: {
  userId: UserId
  kind: SecurityNotificationKind
}): Promise<true | Error> => {
  // Loaded on first send, not at import: the login and identity modules that
  // import this file must not pull Firebase, i18n and Mongo in with it.
  const [
    { getI18nInstance },
    { getLanguageOrDefault },
    { DeviceTokensNotRegisteredNotificationsServiceError, FlashNotificationCategories },
    { removeDeviceTokens },
    { AccountsRepository, UsersRepository },
    { PushNotificationsService },
  ] = await Promise.all([
    import("@config"),
    import("@domain/locale"),
    import("@domain/notifications"),
    import("@app/users/remove-device-tokens"),
    import("@services/mongoose"),
    import("@services/notifications/push-notifications"),
  ])
  const i18n = getI18nInstance()

  const user = await UsersRepository().findById(userId)
  if (user instanceof Error) return user
  if (!user.deviceTokens || user.deviceTokens.length === 0) return true

  const account = await AccountsRepository().findByUserId(userId)
  if (account instanceof Error) return account

  const locale = getLanguageOrDefault(user.language)
  const phraseBase = `notification.security.${kind}`

  const result = await PushNotificationsService().sendFilteredNotification({
    deviceTokens: user.deviceTokens,
    title: i18n.__({ phrase: `${phraseBase}.title`, locale }),
    body: i18n.__({ phrase: `${phraseBase}.body`, locale }),
    notificationCategory: FlashNotificationCategories.Security,
    notificationSettings: account.notificationSettings,
    data: { type: dataTypeFor(kind) },
  })

  if (result instanceof DeviceTokensNotRegisteredNotificationsServiceError) {
    await removeDeviceTokens({ userId, deviceTokens: result.tokens })
    return true
  }
  if (result instanceof Error) return result
  return true
}

/**
 * Fire and forget. The caller is a login or an identity change that has
 * already happened; a push failure is logged and must never change, delay or
 * fail that answer, so nothing here is awaited by the caller and nothing
 * throws out of it.
 */
export const notifySecurityEvent = (args: {
  userId: UserId
  kind: SecurityNotificationKind
}): void => {
  sendSecurityNotification(args)
    .then((result) => {
      if (result instanceof Error) {
        baseLogger.warn(
          { userId: args.userId, kind: args.kind, error: result },
          "Failed to send security push notification",
        )
      }
    })
    .catch((err) =>
      baseLogger.warn(
        { userId: args.userId, kind: args.kind, err },
        "Unexpected error sending security push notification",
      ),
    )
}

export const __test__ = { sendSecurityNotification, dataTypeFor }
