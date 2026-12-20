import { getDefaultFCMTopics } from "@config"

import { InvalidPushNotificationSettingError as InvalidNotificationSettingsError } from "./errors"

export * from "./errors"

export const NotificationType = {
  IntraLedgerReceipt: "intra_ledger_receipt",
  IntraLedgerPayment: "intra_ledger_payment",
  OnchainReceipt: "onchain_receipt",
  OnchainReceiptPending: "onchain_receipt_pending",
  OnchainPayment: "onchain_payment",
  LnInvoicePaid: "paid-invoice",
} as const

export const NotificationChannel = {
  Push: "push",
} as const

// The categories a user can see and switch in the app are Payments, Account,
// Price and Marketing. Security is never filtered: a sign-in or contact-detail
// alert the user muted would defeat its purpose. Balance, Cashout and
// AdminPushNotification predate that list; they stay valid so settings already
// stored with them keep parsing, but no new push should be filed under them.
export const FlashNotificationCategories = {
  Payments: "Payments" as NotificationCategory,
  Account: "Account" as NotificationCategory,
  Security: "Security" as NotificationCategory,
  Price: "Price" as NotificationCategory,
  Marketing: "Marketing" as NotificationCategory,
  Balance: "Balance" as NotificationCategory,
  AdminPushNotification: "AdminPushNotification" as NotificationCategory,
  Cashout: "Cashout" as NotificationCategory,
} as const

// Categories that ignore the user's settings (but not an empty token list).
const UnfilteredNotificationCategories: readonly NotificationCategory[] = [
  FlashNotificationCategories.Security,
]

// The Android notification channel each category is delivered on. The app
// creates these channels at start-up (flash-mobile push-channels.ts); a push
// naming a channel the device does not have falls back to the FCM default, so
// an older app still shows it. Keep the ids in step with the app.
export const AndroidChannelId = {
  Payments: "payments",
  Account: "account",
  Security: "security",
  Price: "price",
  Marketing: "marketing",
} as const

export const androidChannelForCategory = (category: NotificationCategory): string => {
  switch (category) {
    case FlashNotificationCategories.Security:
      return AndroidChannelId.Security
    case FlashNotificationCategories.Account:
    case FlashNotificationCategories.AdminPushNotification:
      return AndroidChannelId.Account
    case FlashNotificationCategories.Price:
      return AndroidChannelId.Price
    case FlashNotificationCategories.Marketing:
      return AndroidChannelId.Marketing
    default:
      return AndroidChannelId.Payments
  }
}

export const checkedToNotificationCategory = (
  notificationCategory: string,
): NotificationCategory | ValidationError => {
  const validNotificationCategories = Object.values(FlashNotificationCategories)
  if (
    !validNotificationCategories.includes(notificationCategory as NotificationCategory)
  ) {
    return new InvalidNotificationSettingsError("Invalid notification category")
  }

  return notificationCategory as NotificationCategory
}

export const enableNotificationChannel = ({
  notificationSettings,
  notificationChannel,
}: {
  notificationSettings: NotificationSettings
  notificationChannel: NotificationChannel
}): NotificationSettings => {
  return setNotificationChannelIsEnabled({
    notificationSettings,
    notificationChannel,
    enabled: true,
  })
}

export const disableNotificationChannel = ({
  notificationSettings,
  notificationChannel,
}: {
  notificationSettings: NotificationSettings
  notificationChannel: NotificationChannel
}): NotificationSettings => {
  return setNotificationChannelIsEnabled({
    notificationSettings,
    notificationChannel,
    enabled: false,
  })
}

const setNotificationChannelIsEnabled = ({
  notificationSettings,
  notificationChannel,
  enabled,
}: {
  notificationSettings: NotificationSettings
  notificationChannel: NotificationChannel
  enabled: boolean
}): NotificationSettings => {
  const notificationChannelSettings = notificationSettings[notificationChannel]
  const enabledChanged = notificationChannelSettings.enabled !== enabled

  const newNotificationSettings = {
    enabled,
    disabledCategories: enabledChanged
      ? []
      : notificationChannelSettings.disabledCategories,
  }

  return {
    ...notificationSettings,
    [notificationChannel]: newNotificationSettings,
  }
}

export const enableNotificationCategory = ({
  notificationSettings,
  notificationChannel,
  notificationCategory,
}: {
  notificationSettings: NotificationSettings
  notificationChannel?: NotificationChannel
  notificationCategory: NotificationCategory
}): NotificationSettings => {
  const notificationChannelsToUpdate: NotificationChannel[] = notificationChannel
    ? [notificationChannel]
    : Object.values(NotificationChannel)

  let newNotificationSettings = notificationSettings

  for (const notificationChannel of notificationChannelsToUpdate) {
    const notificationChannelSettings = notificationSettings[notificationChannel]
    const disabledCategories = notificationChannelSettings.disabledCategories

    const newNotificationChannelSettings = {
      enabled: notificationChannelSettings.enabled,
      disabledCategories: disabledCategories.filter(
        (category) => category !== notificationCategory,
      ),
    }

    newNotificationSettings = {
      ...notificationSettings,
      [notificationChannel]: newNotificationChannelSettings,
    }
  }

  return newNotificationSettings
}

export const disableNotificationCategory = ({
  notificationSettings,
  notificationChannel,
  notificationCategory,
}: {
  notificationSettings: NotificationSettings
  notificationChannel?: NotificationChannel
  notificationCategory: NotificationCategory
}): NotificationSettings => {
  const notificationChannelsToUpdate: NotificationChannel[] = notificationChannel
    ? [notificationChannel]
    : Object.values(NotificationChannel)

  let newNotificationSettings = notificationSettings

  for (const notificationChannel of notificationChannelsToUpdate) {
    const notificationChannelSettings = notificationSettings[notificationChannel]
    const disabledCategories = notificationChannelSettings.disabledCategories
    disabledCategories.push(notificationCategory)
    const uniqueDisabledCategories = [...new Set(disabledCategories)]

    const newNotificationChannelSettings = {
      enabled: notificationChannelSettings.enabled,
      disabledCategories: uniqueDisabledCategories,
    }

    newNotificationSettings = {
      ...notificationSettings,
      [notificationChannel]: newNotificationChannelSettings,
    }
  }

  return newNotificationSettings
}

export const shouldSendNotification = ({
  notificationChannel,
  notificationSettings,
  notificationCategory,
}: {
  notificationChannel: NotificationChannel
  notificationSettings: NotificationSettings
  notificationCategory: NotificationCategory
}): boolean => {
  if (UnfilteredNotificationCategories.includes(notificationCategory)) return true

  const channelNotificationSettings = notificationSettings[notificationChannel]

  if (channelNotificationSettings.enabled) {
    return !channelNotificationSettings.disabledCategories.includes(notificationCategory)
  }

  return false
}

export const checkedToNotificationTopic = (
  t: string,
): NotificationTopic | ValidationError => {
  const topics = getDefaultFCMTopics()
  if (!topics.includes(t)) {
    return new InvalidNotificationSettingsError(
      `Invalid topic. Must be one of: ${topics.join(", ")}`,
    )
  }
  return t as unknown as NotificationTopic
}
