import {
  AUTO_LOCK_COMMENT_PREFIX,
  AbuseStrikeReason,
  AbuseStrikeReasons,
  recordAbuseStrike,
} from "@app/accounts/record-abuse-strike"

import {
  RateLimiterExceededError,
  UnknownRateLimitServiceError,
} from "@domain/rate-limit/errors"
import { UnknownRepositoryError } from "@domain/errors"

const mockMode = jest.fn<SendGuardMode, []>(() => "enforce")
jest.mock("@config", () => ({
  ...jest.requireActual("@config"),
  getAbuseAutoLockMode: () => mockMode(),
  getAbuseStrikeLimits: () => ({ points: 1, duration: 3600, blockDuration: 3600 }),
}))

const mockConsume = jest.fn()
jest.mock("@services/rate-limit", () => ({
  RedisRateLimitService: () => ({ consume: (key: string) => mockConsume(key) }),
}))

const mockFindById = jest.fn()
jest.mock("@services/mongoose", () => ({
  AccountsRepository: () => ({ findById: (id: string) => mockFindById(id) }),
}))

const mockRevokeAll = jest.fn()
jest.mock("@services/mongoose/api-keys", () => ({
  ApiKeysRepository: () => ({ revokeAll: (id: string) => mockRevokeAll(id) }),
}))

const mockUpdateAccountStatus = jest.fn()
jest.mock("@app/accounts/update-account-status", () => ({
  updateAccountStatus: (args: unknown) => mockUpdateAccountStatus(args),
}))

const mockNotifyOpsEvent = jest.fn()
jest.mock("@services/alerts/ops-events", () => ({
  notifyOpsEvent: (event: unknown) => mockNotifyOpsEvent(event),
}))

const mockRecordException = jest.fn()
jest.mock("@services/tracing", () => ({
  recordExceptionInCurrentSpan: (args: unknown) => mockRecordException(args),
}))

const accountId = "account-id" as AccountId
const strike = () =>
  recordAbuseStrike({ accountId, reason: AbuseStrikeReasons.invalidSendAmount })

describe("recordAbuseStrike", () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockMode.mockReturnValue("enforce")
    mockConsume.mockResolvedValue(new RateLimiterExceededError())
    mockFindById.mockResolvedValue({ id: accountId, status: "active" })
    mockUpdateAccountStatus.mockResolvedValue({ id: accountId, status: "locked" })
    mockRevokeAll.mockResolvedValue(2)
  })

  it("only counts a strike that is under the threshold", async () => {
    mockConsume.mockResolvedValue(true)

    expect(await strike()).toBe("counted")
    expect(mockConsume).toHaveBeenCalledWith(accountId)
    expect(mockUpdateAccountStatus).not.toHaveBeenCalled()
    expect(mockNotifyOpsEvent).not.toHaveBeenCalled()
  })

  it("locks, revokes the API keys and tells ops once the threshold is crossed", async () => {
    expect(await strike()).toBe("locked")

    expect(mockUpdateAccountStatus).toHaveBeenCalledWith({
      id: accountId,
      status: "locked",
      comment: expect.stringMatching(
        new RegExp(`^${AUTO_LOCK_COMMENT_PREFIX} repeated invalid-send-amount`),
      ),
    })
    expect(mockRevokeAll).toHaveBeenCalledWith(accountId)
    expect(mockNotifyOpsEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        phase: "auto-locked",
        status: "failed",
        accountId,
        step: "invalid-send-amount",
        meta: { mode: "enforce", apiKeysRevoked: "2" },
      }),
    )
  })

  it.each(["locked", "closed"])(
    "leaves an account that is already %s alone",
    async (status) => {
      mockFindById.mockResolvedValue({ id: accountId, status })

      expect(await strike()).toBe("already-inactive")
      expect(mockUpdateAccountStatus).not.toHaveBeenCalled()
      expect(mockRevokeAll).not.toHaveBeenCalled()
      expect(mockNotifyOpsEvent).not.toHaveBeenCalled()
    },
  )

  describe("log-only", () => {
    beforeEach(() => mockMode.mockReturnValue("log-only"))

    it("reports would-auto-lock and locks nothing", async () => {
      expect(await strike()).toBe("would-lock")

      expect(mockUpdateAccountStatus).not.toHaveBeenCalled()
      expect(mockRevokeAll).not.toHaveBeenCalled()
      expect(mockNotifyOpsEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          phase: "would-auto-lock",
          status: "pending",
          accountId,
          meta: { mode: "log-only" },
        }),
      )
    })
  })

  describe("off", () => {
    beforeEach(() => mockMode.mockReturnValue("off"))

    it("does not even count", async () => {
      expect(await strike()).toBe("off")
      expect(mockConsume).not.toHaveBeenCalled()
    })
  })

  describe("faults never reach the caller", () => {
    it("a Redis fault is recorded and locks nobody", async () => {
      mockConsume.mockResolvedValue(new UnknownRateLimitServiceError("down"))

      expect(await strike()).toBe("failed")
      expect(mockUpdateAccountStatus).not.toHaveBeenCalled()
      expect(mockRecordException).toHaveBeenCalledTimes(1)
    })

    it("a failed lock is recorded and no keys are revoked", async () => {
      mockUpdateAccountStatus.mockResolvedValue(new UnknownRepositoryError("down"))

      expect(await strike()).toBe("failed")
      expect(mockRevokeAll).not.toHaveBeenCalled()
      expect(mockNotifyOpsEvent).not.toHaveBeenCalled()
    })

    it("a failed key revoke is recorded but the lock still stands and is reported", async () => {
      mockRevokeAll.mockResolvedValue(new UnknownRepositoryError("down"))

      expect(await strike()).toBe("locked")
      expect(mockRecordException).toHaveBeenCalledTimes(1)
      expect(mockNotifyOpsEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          phase: "auto-locked",
          meta: { mode: "enforce", apiKeysRevoked: "failed" },
        }),
      )
    })

    it("a thrown error is caught", async () => {
      mockConsume.mockRejectedValue(new Error("boom"))

      expect(await strike()).toBe("failed")
    })

    // Callers fire it without awaiting: a config fault must resolve, not reject.
    it("a fault reading the mode is caught", async () => {
      mockMode.mockImplementation(() => {
        throw new Error("bad config")
      })

      await expect(strike()).resolves.toBe("failed")
      expect(mockConsume).not.toHaveBeenCalled()
    })
  })

  describe("another account's wallet locks on the first try", () => {
    const foreign = () =>
      recordAbuseStrike({ accountId, reason: AbuseStrikeReasons.foreignWalletSend })

    it("locks without counting, so a Redis fault does not matter", async () => {
      mockConsume.mockResolvedValue(new UnknownRateLimitServiceError("down"))

      expect(await foreign()).toBe("locked")
      expect(mockConsume).not.toHaveBeenCalled()
      expect(mockRevokeAll).toHaveBeenCalledWith(accountId)
      expect(mockUpdateAccountStatus).toHaveBeenCalledWith({
        id: accountId,
        status: "locked",
        comment: `${AUTO_LOCK_COMMENT_PREFIX} foreign-wallet-send; review before unlocking`,
      })
    })

    it("does the same for our internal services, but only reports for an API key", async () => {
      const reason = AbuseStrikeReasons.internalService
      expect(await recordAbuseStrike({ accountId, reason, maxMode: "log-only" })).toBe(
        "would-lock",
      )
      expect(await recordAbuseStrike({ accountId, reason })).toBe("locked")
      expect(mockConsume).not.toHaveBeenCalled()
    })

    it("writes one lock for a burst of strikes in one request", async () => {
      const outcomes = await Promise.all([foreign(), foreign(), foreign()])

      expect(outcomes.sort()).toEqual(["already-inactive", "already-inactive", "locked"])
      expect(mockUpdateAccountStatus).toHaveBeenCalledTimes(1)
      expect(mockNotifyOpsEvent).toHaveBeenCalledTimes(1)
    })

    it("can lock again after an unlock, and after a lock that failed", async () => {
      mockUpdateAccountStatus.mockResolvedValueOnce(new UnknownRepositoryError("down"))

      expect(await foreign()).toBe("failed")
      expect(await foreign()).toBe("locked")
      expect(await foreign()).toBe("locked")
    })

    it.each(["new", "pending"])("locks an account that is %s too", async (status) => {
      mockFindById.mockResolvedValue({ id: accountId, status })

      expect(await foreign()).toBe("locked")
    })

    it("still only reports in log-only", async () => {
      mockMode.mockReturnValue("log-only")

      expect(await foreign()).toBe("would-lock")
      expect(mockUpdateAccountStatus).not.toHaveBeenCalled()
    })
  })

  describe("the new sources lock the same way", () => {
    it.each([AbuseStrikeReasons.invalidWithdrawalAmount, AbuseStrikeReasons.forgedId])(
      "%s names itself in the lock comment",
      async (reason) => {
        expect(await recordAbuseStrike({ accountId, reason })).toBe("locked")
        expect(mockUpdateAccountStatus).toHaveBeenCalledWith(
          expect.objectContaining({
            comment: `${AUTO_LOCK_COMMENT_PREFIX} repeated ${reason}; review before unlocking`,
          }),
        )
      },
    )
  })

  describe('maxMode: "log-only" (an API-key caller)', () => {
    const capped = (reason: AbuseStrikeReason = AbuseStrikeReasons.forgedId) =>
      recordAbuseStrike({ accountId, reason, maxMode: "log-only" })

    it("in enforce, counts and reports but never locks or revokes keys", async () => {
      expect(await capped()).toBe("would-lock")

      expect(mockConsume).toHaveBeenCalledWith(accountId)
      expect(mockFindById).not.toHaveBeenCalled()
      expect(mockUpdateAccountStatus).not.toHaveBeenCalled()
      expect(mockRevokeAll).not.toHaveBeenCalled()
      expect(mockNotifyOpsEvent).toHaveBeenCalledTimes(1)
      expect(mockNotifyOpsEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          phase: "would-auto-lock",
          step: "forged-id",
          meta: { mode: "log-only", configuredMode: "enforce", cappedTo: "log-only" },
        }),
      )
    })

    it.each([AbuseStrikeReasons.forgedId, AbuseStrikeReasons.invalidWithdrawalAmount])(
      "%s is capped the same way",
      async (reason) => {
        expect(await capped(reason)).toBe("would-lock")
        expect(mockUpdateAccountStatus).not.toHaveBeenCalled()
        expect(mockRevokeAll).not.toHaveBeenCalled()
      },
    )

    it("still only counts under the threshold", async () => {
      mockConsume.mockResolvedValue(true)

      expect(await capped()).toBe("counted")
      expect(mockNotifyOpsEvent).not.toHaveBeenCalled()
    })

    it("does not count when the mode is off", async () => {
      mockMode.mockReturnValue("off")

      expect(await capped()).toBe("off")
      expect(mockConsume).not.toHaveBeenCalled()
    })
  })
})
