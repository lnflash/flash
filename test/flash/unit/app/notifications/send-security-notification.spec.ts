import {
  __test__,
  notifySecurityEvent,
  SecurityNotificationKind,
} from "@app/notifications/send-security-notification"
import { removeDeviceTokens } from "@app/users/remove-device-tokens"

import { DeviceTokensNotRegisteredNotificationsServiceError } from "@domain/notifications"

import { baseLogger } from "@services/logger"
import { AccountsRepository, UsersRepository } from "@services/mongoose"
import { PushNotificationsService } from "@services/notifications/push-notifications"

jest.mock("@services/mongoose", () => ({
  AccountsRepository: jest.fn(),
  UsersRepository: jest.fn(),
}))

jest.mock("@services/notifications/push-notifications", () => ({
  PushNotificationsService: jest.fn(),
}))

jest.mock("@app/users/remove-device-tokens", () => ({
  removeDeviceTokens: jest.fn().mockResolvedValue(true),
}))

jest.mock("@services/logger", () => ({
  baseLogger: { warn: jest.fn(), info: jest.fn(), error: jest.fn() },
}))

jest.mock("@config", () => ({
  getI18nInstance: jest.fn(() => ({
    __: jest.fn(({ phrase, locale }) => `${locale}:${phrase}`),
  })),
}))

const { sendSecurityNotification, dataTypeFor } = __test__

const userId = "user-id" as UserId
const notificationSettings = { push: { enabled: false, disabledCategories: [] } }

describe("security push notifications", () => {
  const sendFilteredNotification = jest.fn()
  const findUser = jest.fn()

  beforeEach(() => {
    jest.clearAllMocks()
    findUser.mockResolvedValue({
      id: userId,
      deviceTokens: ["token-a", "token-b"],
      language: "es",
    })
    ;(UsersRepository as jest.Mock).mockReturnValue({ findById: findUser })
    ;(AccountsRepository as jest.Mock).mockReturnValue({
      findByUserId: jest.fn().mockResolvedValue({ notificationSettings }),
    })
    sendFilteredNotification.mockResolvedValue({ status: "Sent" })
    ;(PushNotificationsService as jest.Mock).mockReturnValue({ sendFilteredNotification })
  })

  it("sends on the Security category in the user's language with a routable type", async () => {
    expect(
      await sendSecurityNotification({
        userId,
        kind: SecurityNotificationKind.NewSignIn,
      }),
    ).toBe(true)

    expect(sendFilteredNotification).toHaveBeenCalledWith({
      deviceTokens: ["token-a", "token-b"],
      title: "es:notification.security.newSignIn.title",
      body: "es:notification.security.newSignIn.body",
      notificationCategory: "Security",
      notificationSettings,
      data: { type: "security_new_sign_in" },
    })
  })

  it("skips a user with no registered device", async () => {
    findUser.mockResolvedValue({ id: userId, deviceTokens: [], language: "" })
    expect(
      await sendSecurityNotification({
        userId,
        kind: SecurityNotificationKind.EmailAdded,
      }),
    ).toBe(true)
    expect(sendFilteredNotification).not.toHaveBeenCalled()
  })

  it("prunes tokens Firebase no longer knows", async () => {
    sendFilteredNotification.mockResolvedValue(
      new DeviceTokensNotRegisteredNotificationsServiceError(
        ["token-b"] as DeviceToken[],
        1,
        [],
      ),
    )
    expect(
      await sendSecurityNotification({
        userId,
        kind: SecurityNotificationKind.TotpDisabled,
      }),
    ).toBe(true)
    expect(removeDeviceTokens).toHaveBeenCalledWith({
      userId,
      deviceTokens: ["token-b"],
    })
  })

  it("names every kind's data type in snake case", () => {
    expect(Object.values(SecurityNotificationKind).map(dataTypeFor)).toEqual([
      "security_new_sign_in",
      "security_phone_added",
      "security_phone_removed",
      "security_email_added",
      "security_email_removed",
      "security_totp_enabled",
      "security_totp_disabled",
      "security_account_locked",
      "security_account_unlocked",
    ])
  })

  it("has an English and a Spanish title and body for every kind", () => {
    for (const locale of ["en", "es"]) {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const strings = require(`../../../../../src/config/locales/${locale}.json`)
      for (const kind of Object.values(SecurityNotificationKind)) {
        expect(strings.notification.security[kind].title).toEqual(expect.any(String))
        expect(strings.notification.security[kind].body).toEqual(expect.any(String))
      }
    }
  })

  it("never throws into the caller and logs a failed send", async () => {
    sendFilteredNotification.mockRejectedValue(new Error("firebase down"))
    expect(() =>
      notifySecurityEvent({ userId, kind: SecurityNotificationKind.AccountLocked }),
    ).not.toThrow()
    await new Promise(setImmediate)
    expect(baseLogger.warn).toHaveBeenCalled()
  })
})
