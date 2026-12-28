import { toSeconds } from "@domain/primitives"
import { RateLimitConfig, RateLimitPrefix } from "@domain/rate-limit"
import {
  InviteCreateRateLimiterExceededError,
  InviteTargetRateLimiterExceededError,
} from "@domain/rate-limit/errors"
import { consumeLimiter } from "@services/rate-limit"

export const checkInviteCreateRateLimit = async (
  accountId: AccountId,
): Promise<true | InviteCreateRateLimiterExceededError> =>
  consumeLimiter({
    rateLimitConfig: RateLimitConfig.inviteCreate,
    keyToConsume: accountId,
  })

// Invites sent with an API key count against the partner's own limit, not the
// ten a day a person gets in the app.
export const checkApiInviteCreateRateLimit = async ({
  accountId,
  dailyLimit,
}: {
  accountId: AccountId
  dailyLimit: number
}): Promise<true | InviteCreateRateLimiterExceededError> =>
  consumeLimiter({
    rateLimitConfig: {
      key: RateLimitPrefix.apiInviteCreate,
      limits: {
        points: dailyLimit,
        duration: toSeconds(86400), // 24 hours
        blockDuration: toSeconds(0),
      },
      error: InviteCreateRateLimiterExceededError,
    },
    keyToConsume: accountId,
  })

export const checkInviteTargetRateLimit = async (
  contact: string,
): Promise<true | InviteTargetRateLimiterExceededError> =>
  consumeLimiter({
    rateLimitConfig: RateLimitConfig.inviteTarget,
    keyToConsume: contact as IpAddress, // Contact string used as rate limit key
  })
