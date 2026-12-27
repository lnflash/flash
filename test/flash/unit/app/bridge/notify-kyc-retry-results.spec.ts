jest.mock("@services/mongoose/accounts", () => ({ AccountsRepository: jest.fn() }))

jest.mock("@services/bridge/client", () => ({
  __esModule: true,
  default: { getCustomer: jest.fn() },
}))

jest.mock("@app/bridge/send-kyc-notification", () => ({
  sendBridgeKycNotificationBestEffort: jest.fn().mockResolvedValue(undefined),
}))

jest.mock("@services/logger", () => {
  const stub: Record<string, unknown> = { info: jest.fn(), error: jest.fn() }
  stub.child = () => stub
  return { baseLogger: stub }
})

import {
  RETRY_ABANDONED_MS,
  notifyBridgeKycRetryResults,
} from "@app/bridge/notify-kyc-retry-results"
import { sendBridgeKycNotificationBestEffort } from "@app/bridge/send-kyc-notification"
import { RepositoryError } from "@domain/errors"
import BridgeApiClient from "@services/bridge/client"
import { AccountsRepository } from "@services/mongoose/accounts"

const getCustomer = BridgeApiClient.getCustomer as jest.Mock
const sendNotice = sendBridgeKycNotificationBestEffort as jest.Mock

// The spacing of a real try: a start, an echo of it, then the last change.
const STARTED = new Date("2026-01-05T10:00:00.000Z")
const START_ECHO = "2026-01-05T10:00:12.000Z"
const LAST_CHANGE = "2026-01-05T10:15:37.456Z"
const NEXT_JOB_RUN = new Date("2026-01-05T10:45:00.000Z")
const REASONS = [{ reason: "Incorrect ID type selected", created_at: null }]

const retry = { accountId: "account-1", bridgeCustomerId: "cust-1", retriedAt: STARTED }

const listBridgeKycRetries = jest.fn()
const settleBridgeKycRetry = jest.fn()

const customer = (fields: Record<string, unknown>) =>
  getCustomer.mockResolvedValue({
    status: "rejected",
    updated_at: LAST_CHANGE,
    rejection_reasons: REASONS,
    ...fields,
  })

beforeEach(() => {
  jest.clearAllMocks()
  jest.useFakeTimers().setSystemTime(NEXT_JOB_RUN)
  listBridgeKycRetries.mockResolvedValue([retry])
  settleBridgeKycRetry.mockResolvedValue(true)
  ;(AccountsRepository as jest.Mock).mockReturnValue({
    listBridgeKycRetries,
    settleBridgeKycRetry,
  })
})

afterEach(() => jest.useRealTimers())

describe("notifyBridgeKycRetryResults", () => {
  it("tells the customer once when the new try is rejected too", async () => {
    customer({})

    expect(await notifyBridgeKycRetryResults()).toEqual({
      waiting: 0,
      notified: 1,
      failures: 0,
    })
    expect(settleBridgeKycRetry).toHaveBeenCalledWith(retry)
    expect(sendNotice).toHaveBeenCalledTimes(1)
    expect(sendNotice).toHaveBeenCalledWith({
      accountId: "account-1",
      outcome: "rejected",
      kycStatus: "rejected",
      rejectionReasons: REASONS,
    })
  })

  it("waits while only the start itself has touched the customer", async () => {
    customer({ updated_at: START_ECHO })

    expect(await notifyBridgeKycRetryResults()).toMatchObject({ waiting: 1, notified: 0 })
    expect(settleBridgeKycRetry).not.toHaveBeenCalled()
    expect(sendNotice).not.toHaveBeenCalled()
  })

  it("waits while Bridge is still working on the try", async () => {
    jest.setSystemTime(new Date("2026-01-05T10:17:00.000Z"))
    customer({})

    expect(await notifyBridgeKycRetryResults()).toMatchObject({ waiting: 1, notified: 0 })
    expect(settleBridgeKycRetry).not.toHaveBeenCalled()
  })

  it.each(["active", "under_review", "incomplete"])(
    "leaves a result of %s to the webhook",
    async (status) => {
      customer({ status })

      expect(await notifyBridgeKycRetryResults()).toMatchObject({ notified: 0 })
      expect(settleBridgeKycRetry).toHaveBeenCalledWith(retry)
      expect(sendNotice).not.toHaveBeenCalled()
    },
  )

  it("forgets a try nobody finished, without a notice", async () => {
    jest.setSystemTime(STARTED.getTime() + RETRY_ABANDONED_MS)
    customer({ updated_at: START_ECHO })

    await notifyBridgeKycRetryResults()

    expect(settleBridgeKycRetry).toHaveBeenCalledWith(retry)
    expect(sendNotice).not.toHaveBeenCalled()
  })

  it("stays quiet when a status change or a later start got there first", async () => {
    customer({})
    settleBridgeKycRetry.mockResolvedValue(false)

    expect(await notifyBridgeKycRetryResults()).toMatchObject({ notified: 0 })
    expect(sendNotice).not.toHaveBeenCalled()
  })

  it("goes on with the next account when one cannot be read", async () => {
    listBridgeKycRetries.mockResolvedValue([retry, { ...retry, accountId: "account-2" }])
    customer({})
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
