// The REAL i18n instance renders the shipped locale strings, so this checks the text the
// phone shows, not the arguments handed to a stub.
jest.mock("@config", () => ({
  getI18nInstance: (...a: unknown[]) =>
    jest.requireActual("@config").getI18nInstance(...a),
}))

const findById = jest.fn()
const findUserById = jest.fn()
const mockSendFiltered = jest.fn()
jest.mock("@services/mongoose/accounts", () => ({
  AccountsRepository: () => ({ findById }),
}))
jest.mock("@services/mongoose/users", () => ({
  UsersRepository: () => ({ findById: (...a: unknown[]) => findUserById(...a) }),
}))
jest.mock("@services/notifications/push-notifications", () => ({
  PushNotificationsService: () => ({
    sendFilteredNotification: (...a: unknown[]) => mockSendFiltered(...a),
  }),
}))
jest.mock("@app/users/remove-device-tokens", () => ({
  removeDeviceTokens: jest.fn(),
}))
jest.mock("@services/logger", () => {
  const logger = {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
    child: jest.fn(() => logger),
  }
  return { baseLogger: logger }
})

import { sendVirtualCardPushBestEffort } from "@app/virtual-card/send-push"
import { GridCardTransaction } from "@services/grid/types"

const ACCOUNT_ID = "507f1f77bcf86cd799439011"

const transaction = (status: string, descriptor: string) =>
  ({
    status,
    authorizedAmount: { amount: 450 },
    merchant: { descriptor },
  }) as unknown as GridCardTransaction

const sentBody = (): string => mockSendFiltered.mock.calls[0][0].body

beforeEach(() => {
  jest.clearAllMocks()
  findById.mockResolvedValue({
    id: ACCOUNT_ID,
    kratosUserId: "kratos-1",
    notificationSettings: {},
  })
  findUserById.mockResolvedValue({ deviceTokens: ["tok-1"], language: "en" })
  mockSendFiltered.mockResolvedValue({ status: "Sent" })
})

describe("sendVirtualCardPushBestEffort: rendered text", () => {
  it("names the merchant in a purchase push", async () => {
    await sendVirtualCardPushBestEffort({
      accountId: ACCOUNT_ID,
      transaction: transaction("COMPLETED", "Joe's Cafe & Bar"),
    })
    expect(sentBody()).toBe("$4.50 at Joe's Cafe & Bar")
    expect(mockSendFiltered.mock.calls[0][0].data).toEqual({
      type: "virtual_card",
      merchant: "Joe's Cafe & Bar",
    })
  })

  it("names the merchant in a decline push", async () => {
    await sendVirtualCardPushBestEffort({
      accountId: ACCOUNT_ID,
      transaction: transaction("DECLINED", "Corner Shop"),
    })
    expect(sentBody()).toBe("$4.50 at Corner Shop was declined")
  })

  it("names the merchant in Spanish too", async () => {
    findUserById.mockResolvedValue({ deviceTokens: ["tok-1"], language: "es" })
    await sendVirtualCardPushBestEffort({
      accountId: ACCOUNT_ID,
      transaction: transaction("COMPLETED", "Corner Shop"),
    })
    expect(sentBody()).toBe("$4.50 en Corner Shop")
  })
})
