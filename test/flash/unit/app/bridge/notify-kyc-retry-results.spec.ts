jest.mock("@services/mongoose/accounts", () => ({ AccountsRepository: jest.fn() }))

jest.mock("@services/bridge/client", () => ({
  __esModule: true,
  default: { getCustomer: jest.fn() },
}))

jest.mock("@app/bridge/send-kyc-notification", () => ({
  deliverBridgeKycNotification: jest.fn(),
}))

jest.mock("@services/logger", () => {
  const stub: Record<string, unknown> = {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  }
  stub.child = () => stub
  return { baseLogger: stub }
})

import {
  RETRY_ABANDONED_MS,
  notifyBridgeKycRetryResults,
} from "@app/bridge/notify-kyc-retry-results"
import { deliverBridgeKycNotification } from "@app/bridge/send-kyc-notification"
import { RepositoryError } from "@domain/errors"
import { NotificationsServiceError } from "@domain/notifications"
import BridgeApiClient from "@services/bridge/client"
import { AccountsRepository } from "@services/mongoose/accounts"

const getCustomer = BridgeApiClient.getCustomer as jest.Mock
const sendNotice = deliverBridgeKycNotification as jest.Mock

// The spacing of a real try: a start, an echo of it, then the last change.
const STARTED = new Date("2026-01-05T10:00:00.000Z")
const SEEN = new Date("2026-01-05T10:01:00.000Z")
const START_ECHO = "2026-01-05T10:00:12.000Z"
const LAST_CHANGE = "2026-01-05T10:15:37.456Z"
const NEXT_JOB_RUN = new Date("2026-01-05T11:17:00.000Z")
const REASONS = [{ reason: "Incorrect ID type selected", created_at: null }]

const waiting = {
  accountId: "account-1",
  status: "active",
  bridgeCustomerId: "cust-1",
  retry: { startedAt: STARTED, seenAt: SEEN },
}

const listBridgeKycRetries = jest.fn()
const advanceBridgeKycRetry = jest.fn()
const endBridgeKycRetry = jest.fn()

const customer = (fields: Record<string, unknown> = {}) =>
  getCustomer.mockResolvedValue({
    status: "rejected",
    updated_at: LAST_CHANGE,
    rejection_reasons: REASONS,
    ...fields,
  })

beforeEach(() => {
  jest.resetAllMocks()
  jest.useFakeTimers().setSystemTime(NEXT_JOB_RUN)
  listBridgeKycRetries.mockResolvedValue([waiting])
  advanceBridgeKycRetry.mockResolvedValue(true)
  endBridgeKycRetry.mockResolvedValue(true)
  sendNotice.mockResolvedValue(true)
  ;(AccountsRepository as jest.Mock).mockReturnValue({
    listBridgeKycRetries,
    advanceBridgeKycRetry,
    endBridgeKycRetry,
  })
})

afterEach(() => jest.useRealTimers())

describe("notifyBridgeKycRetryResults", () => {
  it("tells the customer when the new try is rejected too", async () => {
    customer()

    expect(await notifyBridgeKycRetryResults()).toEqual({
      waiting: 0,
      notified: 1,
      failures: 0,
    })
    expect(sendNotice).toHaveBeenCalledTimes(1)
    expect(sendNotice).toHaveBeenCalledWith({
      accountId: "account-1",
      outcome: "rejected",
      kycStatus: "rejected",
      rejectionReasons: REASONS,
    })
  })

  it("goes on waiting from that change, so it is told once and a later one is still seen", async () => {
    customer()
    const told = {
      ...waiting,
      retry: { startedAt: STARTED, seenAt: new Date(LAST_CHANGE) },
    }

    await notifyBridgeKycRetryResults()
    expect(advanceBridgeKycRetry.mock.calls).toEqual([
      ["account-1", SEEN, told.retry.seenAt],
    ])
    expect(endBridgeKycRetry).not.toHaveBeenCalled()

    listBridgeKycRetries.mockResolvedValue([told])
    expect(await notifyBridgeKycRetryResults()).toMatchObject({ waiting: 1, notified: 0 })

    customer({ updated_at: "2026-01-05T10:40:00.000Z" })
    expect(await notifyBridgeKycRetryResults()).toMatchObject({ notified: 1 })
  })

  it("waits while only the start itself has touched the customer", async () => {
    customer({ updated_at: START_ECHO })

    expect(await notifyBridgeKycRetryResults()).toMatchObject({ waiting: 1, notified: 0 })
    expect(advanceBridgeKycRetry).not.toHaveBeenCalled()
    expect(endBridgeKycRetry).not.toHaveBeenCalled()
  })

  it("waits while the user or Bridge may still be busy with the try", async () => {
    jest.setSystemTime(new Date("2026-01-05T10:45:00.000Z"))
    customer()

    expect(await notifyBridgeKycRetryResults()).toMatchObject({ waiting: 1, notified: 0 })
    expect(sendNotice).not.toHaveBeenCalled()
  })

  it.each(["active", "under_review", "incomplete"])(
    "leaves a result of %s to the webhook",
    async (status) => {
      customer({ status })

      expect(await notifyBridgeKycRetryResults()).toMatchObject({ notified: 0 })
      expect(endBridgeKycRetry).toHaveBeenCalledWith("account-1", SEEN)
      expect(sendNotice).not.toHaveBeenCalled()
    },
  )

  it("forgets a try nobody finished, without a notice", async () => {
    jest.setSystemTime(STARTED.getTime() + RETRY_ABANDONED_MS)
    customer({ updated_at: START_ECHO })

    await notifyBridgeKycRetryResults()

    expect(endBridgeKycRetry).toHaveBeenCalledWith("account-1", SEEN)
    expect(sendNotice).not.toHaveBeenCalled()
  })

  it.each(["closed", "locked"])("tells a %s account nothing", async (status) => {
    listBridgeKycRetries.mockResolvedValue([{ ...waiting, status }])
    customer()

    expect(await notifyBridgeKycRetryResults()).toMatchObject({ notified: 0 })
    expect(endBridgeKycRetry).toHaveBeenCalledWith("account-1", SEEN)
    expect(sendNotice).not.toHaveBeenCalled()
  })

  describe("the notice cannot be sent", () => {
    beforeEach(() => {
      customer()
      sendNotice.mockResolvedValue(new NotificationsServiceError())
    })

    it("leaves it for the next run", async () => {
      expect(await notifyBridgeKycRetryResults()).toMatchObject({
        notified: 0,
        failures: 1,
      })
      expect(advanceBridgeKycRetry).not.toHaveBeenCalled()
      expect(endBridgeKycRetry).not.toHaveBeenCalled()
    })

    it("gives up in the end", async () => {
      jest.setSystemTime(STARTED.getTime() + RETRY_ABANDONED_MS)

      expect(await notifyBridgeKycRetryResults()).toMatchObject({ failures: 1 })
      expect(endBridgeKycRetry).toHaveBeenCalledWith("account-1", SEEN)
    })
  })

  it("goes on with the next account when one cannot be read", async () => {
    listBridgeKycRetries.mockResolvedValue([
      waiting,
      { ...waiting, accountId: "account-2" },
    ])
    customer()
    getCustomer.mockRejectedValueOnce(new Error("timeout"))

    expect(await notifyBridgeKycRetryResults()).toEqual({
      waiting: 0,
      notified: 1,
      failures: 1,
    })
    expect(sendNotice).toHaveBeenCalledWith(
      expect.objectContaining({ accountId: "account-2" }),
    )
  })

  it("returns the error when the accounts cannot be read", async () => {
    listBridgeKycRetries.mockResolvedValue(new RepositoryError("down"))

    expect(await notifyBridgeKycRetryResults()).toBeInstanceOf(RepositoryError)
  })
})
