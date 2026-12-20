import {
  LN_SEND_OUTCOME_MAX_AGE_MS,
  nextOutcomeCheck,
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
  deferLnSendOutcomeCheck,
  dropLnSendOutcomeNotice,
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
  deferLnSendOutcomeCheck: jest.fn(),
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
const pendingAt = new Date(now.getTime() - 5 * 60 * 1000)
const row = { ...key, pendingAt }
const notificationSettings = { push: { enabled: true, disabledCategories: [] } }

describe("notifyLnSendOutcomes", () => {
  const sendFilteredNotification = jest.fn()

  beforeEach(() => {
    jest.clearAllMocks()
    ;(listLnSendsAwaitingOutcome as jest.Mock).mockResolvedValue([row])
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

  it("reads the sends whose next check is due", async () => {
    ;(getLnSendStatusByHash as jest.Mock).mockResolvedValue(PaymentSendStatus.Pending)
    await notifyLnSendOutcomes({ now })
    expect(listLnSendsAwaitingOutcome).toHaveBeenCalledWith({ dueBy: now, limit: 50 })
  })

  it("drops, without a push or an IBEX read, a send pending for over a day", async () => {
    ;(listLnSendsAwaitingOutcome as jest.Mock).mockResolvedValue([
      { ...key, pendingAt: new Date(now.getTime() - LN_SEND_OUTCOME_MAX_AGE_MS - 1) },
    ])
    await notifyLnSendOutcomes({ now })
    expect(dropLnSendOutcomeNotice).toHaveBeenCalledWith(key)
    expect(getLnSendStatusByHash).not.toHaveBeenCalled()
    expect(sendFilteredNotification).not.toHaveBeenCalled()
  })

  it("backs off between 1 and 30 minutes as a send ages", () => {
    const at = (minutesAgo: number) => new Date(now.getTime() - minutesAgo * 60_000)
    const delayMin = (d: Date) => (d.getTime() - now.getTime()) / 60_000
    expect(delayMin(nextOutcomeCheck(at(2), now))).toBe(1)
    expect(delayMin(nextOutcomeCheck(at(100), now))).toBe(10)
    expect(delayMin(nextOutcomeCheck(at(1000), now))).toBe(30)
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
    expect(deferLnSendOutcomeCheck).not.toHaveBeenCalled()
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
      expect(deferLnSendOutcomeCheck).toHaveBeenCalledWith(
        key,
        nextOutcomeCheck(pendingAt, now),
      )
    },
  )

  it("sends nothing when another replica already claimed it", async () => {
    ;(getLnSendStatusByHash as jest.Mock).mockResolvedValue(PaymentSendStatus.Success)
    ;(claimLnSendOutcomeNotice as jest.Mock).mockResolvedValue(false)
    await notifyLnSendOutcomes({ now })
    expect(sendFilteredNotification).not.toHaveBeenCalled()
  })

  it("counts an IBEX read error and keeps going", async () => {
    ;(listLnSendsAwaitingOutcome as jest.Mock).mockResolvedValue([row, row])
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
