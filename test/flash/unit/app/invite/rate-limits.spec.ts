import { RateLimitConfig } from "@domain/rate-limit"
import { InviteCreateRateLimiterExceededError } from "@domain/rate-limit/errors"

const mockConsumeLimiter = jest.fn()
jest.mock("@services/rate-limit", () => ({
  consumeLimiter: (args: unknown) => mockConsumeLimiter(args),
}))

import {
  checkApiInviteCreateRateLimit,
  checkInviteCreateRateLimit,
  checkInviteTargetRateLimit,
} from "@app/invite/rate-limits"

describe("invite rate-limits", () => {
  beforeEach(() => jest.clearAllMocks())

  describe("checkInviteCreateRateLimit", () => {
    it("consumes the inviteCreate limiter keyed by accountId and passes through true", async () => {
      mockConsumeLimiter.mockResolvedValue(true)
      const accountId = "507f1f77bcf86cd799439011" as AccountId

      const result = await checkInviteCreateRateLimit(accountId)

      expect(result).toBe(true)
      expect(mockConsumeLimiter).toHaveBeenCalledWith({
        rateLimitConfig: RateLimitConfig.inviteCreate,
        keyToConsume: accountId,
      })
    })

    it("returns the limiter error when exceeded", async () => {
      const err = new InviteCreateRateLimiterExceededError()
      mockConsumeLimiter.mockResolvedValue(err)

      const result = await checkInviteCreateRateLimit(
        "507f1f77bcf86cd799439011" as AccountId,
      )

      expect(result).toBe(err)
    })
  })

  describe("checkApiInviteCreateRateLimit", () => {
    it("consumes the partner's own number of invites a day, apart from the app's", async () => {
      mockConsumeLimiter.mockResolvedValue(true)
      const accountId = "507f1f77bcf86cd799439011" as AccountId

      expect(await checkApiInviteCreateRateLimit({ accountId, dailyLimit: 40 })).toBe(
        true,
      )

      const { rateLimitConfig, keyToConsume } = mockConsumeLimiter.mock.calls[0][0]
      expect(keyToConsume).toBe(accountId)
      expect(rateLimitConfig.limits).toEqual({
        points: 40,
        duration: 24 * 60 * 60,
        blockDuration: 0,
      })
      expect(rateLimitConfig.key).not.toBe(RateLimitConfig.inviteCreate.key)
    })
  })

  describe("checkInviteTargetRateLimit", () => {
    it("consumes the inviteTarget limiter keyed by contact", async () => {
      mockConsumeLimiter.mockResolvedValue(true)

      const result = await checkInviteTargetRateLimit("+12025550123")

      expect(result).toBe(true)
      expect(mockConsumeLimiter).toHaveBeenCalledWith({
        rateLimitConfig: RateLimitConfig.inviteTarget,
        keyToConsume: "+12025550123",
      })
    })
  })
})
