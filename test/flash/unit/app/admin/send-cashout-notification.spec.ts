import { sendCashoutNotification } from "@app/admin/send-cashout-notification"
import { MoneyAmount } from "@domain/shared"
import { AccountsRepository } from "@services/mongoose/accounts"
import { UsersRepository } from "@services/mongoose/users"
import { PushNotificationsService } from "@services/notifications/push-notifications"
import { getI18nInstance } from "@config"

jest.mock("@services/mongoose/accounts", () => ({
  AccountsRepository: jest.fn(),
}))

jest.mock("@services/mongoose/users", () => ({
  UsersRepository: jest.fn(),
}))

jest.mock("@services/notifications/push-notifications", () => ({
  PushNotificationsService: jest.fn(),
}))

jest.mock("@config", () => {
  const mockI18n = {
    __: jest
      .fn()
      .mockImplementation(
        ({ phrase }, options) => `${phrase} ${JSON.stringify(options)}`,
      ),
  }
  return {
    getI18nInstance: jest.fn(() => mockI18n),
  }
})

describe("sendCashoutNotification", () => {
  const accountId = "account-id" as AccountUuid
  const amount = {
    currencyCode: "USD",
    i18n: () => "1.00 USD",
    toString: () => "100",
  } as unknown as MoneyAmount

  const notificationSettings = { push: { enabled: true, disabledCategories: [] } }
  const mockAccount = {
    uuid: accountId,
    kratosUserId: "user-id",
    notificationSettings,
  }

  const mockUser = {
    deviceTokens: ["token-1", "token-2"],
    language: "es",
  }

  const sendFilteredNotification = jest.fn().mockResolvedValue({ status: "Sent" })
  const mockI18n = getI18nInstance()

  beforeEach(() => {
    jest.clearAllMocks()
    ;(AccountsRepository as jest.Mock).mockReturnValue({
      findByUuid: jest.fn().mockResolvedValue(mockAccount),
    })
    ;(UsersRepository as jest.Mock).mockReturnValue({
      findById: jest.fn().mockResolvedValue(mockUser),
    })
    ;(PushNotificationsService as jest.Mock).mockReturnValue({
      sendFilteredNotification,
    })
    ;(getI18nInstance as jest.Mock).mockReturnValue(mockI18n)
  })

  it("sends a filtered, localized push on the Payments category", async () => {
    const result = await sendCashoutNotification(accountId, amount)

    expect(result).toBe(true)
    expect(sendFilteredNotification).toHaveBeenCalledWith({
      deviceTokens: mockUser.deviceTokens,
      title: mockI18n.__(
        { phrase: "notification.cashout.title", locale: "es" },
        { currency: amount.currencyCode },
      ),
      body: mockI18n.__(
        { phrase: "notification.cashout.body", locale: "es" },
        { amount: amount.i18n() },
      ),
      data: {
        type: "cashout_sent",
        amount: String(amount),
        currency: amount.currencyCode,
      },
      notificationCategory: "Payments",
      notificationSettings,
    })
  })

  it("reports success when the user muted Payments", async () => {
    sendFilteredNotification.mockResolvedValueOnce({ status: "Filtered" })
    expect(await sendCashoutNotification(accountId, amount)).toBe(true)
  })

  it("returns error if account is not found", async () => {
    const error = new Error("Account not found")
    ;(AccountsRepository as jest.Mock).mockReturnValue({
      findByUuid: jest.fn().mockResolvedValue(error),
    })

    const result = await sendCashoutNotification(accountId, amount)

    expect(result).toBe(error)
    expect(sendFilteredNotification).not.toHaveBeenCalled()
  })

  it("returns error if user is not found", async () => {
    const error = new Error("User not found")
    ;(UsersRepository as jest.Mock).mockReturnValue({
      findById: jest.fn().mockResolvedValue(error),
    })

    const result = await sendCashoutNotification(accountId, amount)

    expect(result).toBe(error)
    expect(sendFilteredNotification).not.toHaveBeenCalled()
  })
})
