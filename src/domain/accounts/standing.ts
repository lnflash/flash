import { AccountLevel, AccountStatus, effectiveAccountLevel } from "./primitives"

export const UNKNOWN_ACCOUNT_STATUS = "unknown"

const STATUSES: readonly unknown[] = Object.values(AccountStatus)
const LEVELS: readonly unknown[] = Object.values(AccountLevel)

const isAccountStatus = (status: unknown): status is AccountStatus =>
  STATUSES.includes(status)

const isAccountLevel = (level: unknown): level is AccountLevel => LEVELS.includes(level)

/**
 * Where an account stands, from the two stored fields that say so. Either may
 * be missing on an old record, and that is an answer too:
 *
 *   status    the last entry of the history, or "unknown" when the history is
 *             empty or its last entry is not one of the statuses
 *   active    true only when the status is exactly "active"
 *   level     a record with no level reads as level 0 (effectiveAccountLevel),
 *             and so does a value that is not a level
 *   lockedAt  when the lock that holds now began; null when the account is
 *             not locked, and also when the record holds no time for that
 *             lock. `status` says whether the account is locked, not `lockedAt`
 */
export const accountStanding = ({
  level,
  statusHistory,
}: Pick<AccountStandingRecord, "level" | "statusHistory">): AccountStanding => {
  const history = Array.isArray(statusHistory) ? statusHistory : []

  const current = history[history.length - 1]?.status
  const status = isAccountStatus(current) ? current : UNKNOWN_ACCOUNT_STATUS

  return {
    status,
    active: status === AccountStatus.Active,
    level: effectiveAccountLevel(isAccountLevel(level) ? level : undefined),
    lockedAt: status === AccountStatus.Locked ? lockStartedAt(history) : null,
  }
}

// The time of the first entry in the run of "locked" entries that ends the
// history. A lock from before an unlock is not part of that run. null when
// that entry carries no time: a later entry of the run is not when the lock
// began, so its time is not given in its place.
const lockStartedAt = (history: AccountStatusHistory): Date | null => {
  let first = history.length - 1
  while (first > 0 && history[first - 1]?.status === AccountStatus.Locked) first--

  const at = history[first]?.updatedAt
  return at instanceof Date && !Number.isNaN(at.getTime()) ? at : null
}
