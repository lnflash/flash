import { getAbuseAutoLockMode, getAbuseStrikeLimits } from "@config"

import { AccountStatus, isAccessEnded } from "@domain/accounts/primitives"
import { RateLimitPrefix } from "@domain/rate-limit"
import { RateLimiterExceededError } from "@domain/rate-limit/errors"
import { ErrorLevel } from "@domain/shared"

import { notifyOpsEvent } from "@services/alerts/ops-events"
import { baseLogger } from "@services/logger"
import { AccountsRepository } from "@services/mongoose"
import { ApiKeysRepository } from "@services/mongoose/api-keys"
import { RedisRateLimitService } from "@services/rate-limit"
import { recordExceptionInCurrentSpan } from "@services/tracing"

import { updateAccountStatus } from "./update-account-status"

/**
 * Abuse auto-lock.
 *
 * A STRIKE is a request the Flash apps cannot produce: only a hand-written
 * client sends it, so it says something about the caller and nothing about a
 * confused user. The sources are listed in docs/abuse-auto-lock.md. Add
 * a source by calling `recordAbuseStrike` from the place that refuses the
 * request, and by adding its name to `AbuseStrikeReasons`. Do NOT add anything
 * a real user can trigger by mistake (a wrong PIN, an over-limit amount, a
 * mistyped address, a well-formed id that is simply not found): the outcome
 * here is a locked account. Each mutation field earns at most one strike (a
 * document that aliases one mutation can earn one per alias).
 *
 * Strikes are counted per account in Redis (`rateLimits.abuseStrike`; the
 * default tolerates one an hour, so the second locks). Crossing the threshold:
 *
 *   off       nothing is counted.
 *   log-only  DEFAULT. Posts a `would-auto-lock` ops event. Nothing is locked.
 *   enforce   locks the account with a comment that starts with
 *             `AUTO_LOCK_COMMENT_PREFIX` (what a reviewer searches for),
 *             revokes its API keys, and posts an `auto-locked` ops event.
 *
 * One strike needs no second: `foreign-wallet-send` locks on the FIRST try
 * (`LockOnFirstStrike`), whether it came from the app or an API key. A wallet
 * is spent by its owner or by nobody. It is not counted, so a Redis fault does
 * not let it through either. `blocked-email-domain` and `internal-service` lock
 * on the first try too.
 *
 * `maxMode: "log-only"` caps the mode for one strike: it is still counted and
 * crossing the threshold still posts `would-auto-lock`, but nothing is locked
 * and no key is revoked, whatever `abuseAutoLock.mode` says. The
 * `forged-id`, `invalid-invoice-amount` and `invalid-withdrawal-amount` sources
 * pass it when the request carries an API key (`isApiKeySessionId`): a merchant script retrying a
 * mistyped id must not lock itself and lose its keys. The LNURL-pay route passes
 * it for `internal-target`: there the payee's wallet provider gave the address,
 * and a provider's DNS fault must not lock its customers.
 *
 * Unlocking is a person's decision, through the admin panel as for any lock.
 *
 * Never throws and never returns an error: callers fire it and move on, and a
 * Redis or Mongo fault here must not change the outcome of the request that
 * earned the strike. A fault is recorded on the span instead.
 */

export const AbuseStrikeReasons = {
  // The send guard refused a zero, negative, non-finite or fractional amount.
  invalidSendAmount: "invalid-send-amount",
  // A negative amount on an invoice for the caller's own wallet.
  invalidInvoiceAmount: "invalid-invoice-amount",
  // A send or cash-out from a wallet that belongs to another account.
  foreignWalletSend: "foreign-wallet-send",
  // A Bridge withdrawal amount that is negative, non-finite or malformed (an
  // exact zero is refused without a strike).
  invalidWithdrawalAmount: "invalid-withdrawal-amount",
  // A malformed wallet or offer id, or the all-zero UUID as any id, on a
  // money call.
  forgedId: "forged-id",
  // HTML or template code in text that goes to ERPNext.
  plantedCode: "planted-code",
  // An external wallet or callback address that points at our own network.
  internalTarget: "internal-target",
  // The same, where it names a service in our cluster or the cloud metadata
  // service, or hides an internal IP address.
  internalService: "internal-service",
  // An email address at a domain on `blockedEmailDomains`.
  blockedEmailDomain: "blocked-email-domain",
} as const

export type AbuseStrikeReason =
  (typeof AbuseStrikeReasons)[keyof typeof AbuseStrikeReasons]

// Refused once is enough: these lock without waiting for a second strike.
export const LockOnFirstStrike: ReadonlySet<AbuseStrikeReason> = new Set([
  AbuseStrikeReasons.foreignWalletSend,
  AbuseStrikeReasons.internalService,
  AbuseStrikeReasons.blockedEmailDomain,
])

// Accounts being locked by this process. A document that names the wallet in
// many aliases strikes them all at once, and must not write one lock each.
const locking = new Set<AccountId>()

export const AUTO_LOCK_COMMENT_PREFIX = "auto-lock:"

export type AbuseStrikeOutcome =
  | "off"
  | "counted"
  | "would-lock"
  | "locked"
  | "already-inactive"
  | "failed"

// The only cap there is: a strike that may count and report, never lock.
export type AbuseStrikeMaxMode = "log-only"

const fault = (error: Error, accountId: AccountId, step: string): "failed" => {
  recordExceptionInCurrentSpan({
    error,
    level: ErrorLevel.Critical,
    fallbackMsg: "abuse auto-lock could not complete",
    attributes: { "abuseAutoLock.accountId": accountId, "abuseAutoLock.step": step },
  })
  baseLogger.error({ error, accountId, step }, "abuse auto-lock could not complete")
  return "failed"
}

export const recordAbuseStrike = async ({
  accountId,
  reason,
  maxMode,
}: {
  accountId: AccountId
  reason: AbuseStrikeReason
  maxMode?: AbuseStrikeMaxMode
}): Promise<AbuseStrikeOutcome> => {
  let claimed = false
  try {
    // Inside the try: a config fault must not become an unhandled rejection
    // in a caller that fires this without awaiting it.
    const configuredMode = getAbuseAutoLockMode()
    if (configuredMode === "off") return "off"
    const mode =
      maxMode === "log-only" && configuredMode === "enforce" ? "log-only" : configuredMode

    const first = LockOnFirstStrike.has(reason)
    if (!first) {
      const strike = await RedisRateLimitService({
        keyPrefix: RateLimitPrefix.abuseStrike,
        limitOptions: getAbuseStrikeLimits(),
      }).consume(accountId)

      if (strike === true) return "counted"
      if (!(strike instanceof RateLimiterExceededError)) {
        return fault(strike, accountId, "count")
      }
    }

    if (mode !== "enforce") {
      notifyOpsEvent({
        flow: "customer",
        phase: "would-auto-lock",
        status: "pending",
        accountId,
        step: reason,
        meta: maxMode ? { mode, configuredMode, cappedTo: maxMode } : { mode },
      })
      return "would-lock"
    }

    if (locking.has(accountId)) return "already-inactive"
    locking.add(accountId)
    claimed = true

    // Read the account fresh: the caller's copy predates this request, and a
    // burst of strikes must not stack one status entry per request.
    const account = await AccountsRepository().findById(accountId)
    if (account instanceof Error) return fault(account, accountId, "find")
    if (isAccessEnded(account)) return "already-inactive"

    const locked = await updateAccountStatus({
      id: accountId,
      status: AccountStatus.Locked,
      comment: `${AUTO_LOCK_COMMENT_PREFIX} ${first ? "" : "repeated "}${reason}; review before unlocking`,
    })
    if (locked instanceof Error) return fault(locked, accountId, "lock")

    // verifyApiKey already refuses a locked account's keys. Revoking them as
    // well means an unlock does not hand a prober its keys back.
    const revoked = await ApiKeysRepository().revokeAll(accountId)
    if (revoked instanceof Error) fault(revoked, accountId, "revoke-keys")

    notifyOpsEvent({
      flow: "customer",
      phase: "auto-locked",
      status: "failed",
      accountId,
      step: reason,
      meta: {
        mode,
        apiKeysRevoked: revoked instanceof Error ? "failed" : String(revoked),
      },
    })
    return "locked"
  } catch (err) {
    return fault(
      err instanceof Error ? err : new Error(String(err)),
      accountId,
      "unexpected",
    )
  } finally {
    if (claimed) locking.delete(accountId)
  }
}
