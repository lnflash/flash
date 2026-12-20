import {
  LN_SEND_OUTCOME_MAX_AGE_MS,
  LN_SEND_OUTCOME_MIN_AGE_MS,
  notifyLnSendOutcomes,
} from "@app/payments/notify-ln-send-outcomes"
import { getLnSendStatusByHash } from "@app/payments/ln-send-status"

import { PaymentSendStatus } from "@domain/bitcoin/lightning"

import {
  AccountsRepository,
  UsersRepository,
  WalletsRepository,
} from "@services/mongoose"
import {
  claimLnSendOutcomeNotice,
  listLnSendsAwaitingOutcome,
} from "@services/mongoose/internal-transfer-invoices"
import { PushNotificationsService } from "@services/notifications/push-notifications"

jest.mock("@app/payments/ln-send-status", () => ({ getLnSendStatusByHash: jest.fn() }))

jest.mock("@services/mongoose", () => ({
  AccountsRepository: jest.fn(),
  UsersRepository: jest.fn(),
  WalletsRepository: jest.fn(),
}))

jest.mock("@services/mongoose/internal-transfer-invoices", () => ({
  listLnSendsAwaitingOutcome: jest.fn(),
  claimLnSendOutcomeNotice: jest.fn(),
  dropLnSendOutcomeNotice: jest.fn(),
}))

jest.mock("@services/notifications/push-notifications", () => ({
  PushNotificationsService: jest.fn(),
}))

jest.mock("@app/users/remove-device-tokens", () => ({ removeDeviceTokens: jest.fn() }))

jest.mock("@services/logger", () => {
  const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() }
  return { baseLogger: { ...logger, child: () => logger } }
})

jest.mock("@config", () => ({
  getI18nInstance: jest.fn(() => ({ __: jest.fn(({ phrase }) => phrase) })),
}))

const now = new Date("2026-12-20T12:00:00Z")
const HASH = "a".repeat(64)
const key = { paymentHash: HASH, senderWalletId: "wallet-1" }
const notificationSettings = { push: { enabled: true, disabledCategories: [] } }

describe("notifyLnSendOutcomes", () => {
  const sendFilteredNotification = jest.fn()

  beforeEach(() => {
    jest.clearAllMocks()
    ;(listLnSendsAwaitingOutcome as jest.Mock).mockResolvedValue([key])
    ;(claimLnSendOutcomeNotice as jest.Mock).mockResolvedValue(true)
    ;(WalletsRepository as jest.Mock).mockReturnValue({
      findById: jest.fn().mockResolvedValue({ accountId: "acct-1", currency: "USD" }),
    })
    ;(AccountsRepository as jest.Mock).mockReturnValue({
      findById: jest
        .fn()
        .mockResolvedValue({ kratosUserId: "user-1", notificationSettings }),
    })
    ;(UsersRepository as jest.Mock).mockReturnValue({
      findById: jest
        .fn()
        .mockResolvedValue({ id: "user-1", deviceTokens: ["t"], language: "en" }),
    })
    sendFilteredNotification.mockResolvedValue({ status: "Sent" })
    ;(PushNotificationsService as jest.Mock).mockReturnValue({ sendFilteredNotification })
  })

  it("scans sends between one minute and one day old", async () => {
    ;(getLnSendStatusByHash as jest.Mock).mockResolvedValue(PaymentSendStatus.Pending)
    await notifyLnSendOutcomes({ now })
    expect(listLnSendsAwaitingOutcome).toHaveBeenCalledWith({
      createdAfter: new Date(now.getTime() - LN_SEND_OUTCOME_MAX_AGE_MS),
      createdBefore: new Date(now.getTime() - LN_SEND_OUTCOME_MIN_AGE_MS),
      limit: 50,
    })
  })

  it.each([
    [PaymentSendStatus.Success, "ln_send_succeeded", "notification.lnSend.succeeded"],
    [PaymentSendStatus.Failure, "ln_send_failed", "notification.lnSend.failed"],
  ])("claims, then tells the sender the outcome (%p)", async (status, type, phrase) => {
    ;(getLnSendStatusByHash as jest.Mock).mockResolvedValue(status)

    expect(await notifyLnSendOutcomes({ now })).toEqual({
      sent: 1,
      waiting: 0,
      errors: 0,
    })
    expect(claimLnSendOutcomeNotice).toHaveBeenCalledWith(key, now)
    expect(sendFilteredNotification).toHaveBeenCalledWith({
      deviceTokens: ["t"],
      title: `${phrase}.title`,
      body: `${phrase}.body`,
      notificationCategory: "Payments",
      notificationSettings,
      data: { type, walletId: "wallet-1", currency: "USD", paymentHash: HASH },
    })
  })

  it.each([[PaymentSendStatus.Pending], [null]])(
    "leaves a send it cannot call yet waiting (%p)",
    async (status) => {
      ;(getLnSendStatusByHash as jest.Mock).mockResolvedValue(status)
      expect(await notifyLnSendOutcomes({ now })).toEqual({
        sent: 0,
        waiting: 1,
        errors: 0,
      })
      expect(claimLnSendOutcomeNotice).not.toHaveBeenCalled()
      expect(sendFilteredNotification).not.toHaveBeenCalled()
    },
  )

  it("sends nothing when another replica already claimed it", async () => {
    ;(getLnSendStatusByHash as jest.Mock).mockResolvedValue(PaymentSendStatus.Success)
    ;(claimLnSendOutcomeNotice as jest.Mock).mockResolvedValue(false)
    await notifyLnSendOutcomes({ now })
    expect(sendFilteredNotification).not.toHaveBeenCalled()
  })

  it("counts an IBEX read error and keeps going", async () => {
    ;(listLnSendsAwaitingOutcome as jest.Mock).mockResolvedValue([key, key])
    ;(getLnSendStatusByHash as jest.Mock)
      .mockResolvedValueOnce(new Error("ibex down"))
      .mockResolvedValueOnce(PaymentSendStatus.Success)
    expect(await notifyLnSendOutcomes({ now })).toEqual({
      sent: 1,
      waiting: 0,
      errors: 1,
    })
  })
})
