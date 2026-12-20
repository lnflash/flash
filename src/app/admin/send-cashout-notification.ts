import { getI18nInstance } from "@config"
import {
  FlashNotificationCategories,
  NotificationsServiceError,
} from "@domain/notifications"
import { getLanguageOrDefault } from "@domain/locale"
import { MoneyAmount } from "@domain/shared"
import { AccountsRepository } from "@services/mongoose/accounts"
import { UsersRepository } from "@services/mongoose/users"
import { PushNotificationsService } from "@services/notifications/push-notifications"

const i18n = getI18nInstance()

export const sendCashoutNotification = async (
  accountId: AccountUuid,
  amount: MoneyAmount,
): Promise<true | ApplicationError> => {
  const accountsRepo = AccountsRepository()
  const account = await accountsRepo.findByUuid(accountId)
  if (account instanceof Error) return account
  const kratosUserId = account.kratosUserId

  const usersRepo = UsersRepository()
  const user = await usersRepo.findById(kratosUserId)
  if (user instanceof Error) return user

  const currency = amount.currencyCode
  const locale = getLanguageOrDefault(user.language)

  // Filtered on Payments like every other money push: the user's settings and
  // language apply, and a muted category reports success (nothing to deliver).
  const result = await PushNotificationsService().sendFilteredNotification({
    deviceTokens: user.deviceTokens,
    title: i18n.__({ phrase: "notification.cashout.title", locale }, { currency }),
    body: i18n.__(
      { phrase: "notification.cashout.body", locale },
      { amount: amount.i18n() },
    ),
    data: { type: "cashout_sent", amount: String(amount), currency },
    notificationCategory: FlashNotificationCategories.Payments,
    notificationSettings: account.notificationSettings,
  })
  if (result instanceof NotificationsServiceError) return result

  return true
}
