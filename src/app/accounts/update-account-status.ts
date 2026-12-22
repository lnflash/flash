import {
  ACCESS_ENDED_STATUSES,
  AccountStatus,
  checkedAccountStatus,
  checkedToAccountId,
} from "@domain/accounts"
import {
  notifySecurityEvent,
  SecurityNotificationKind,
} from "@app/notifications/send-security-notification"
import { ErrorLevel } from "@domain/shared"
import { revokeAllSessions } from "@services/kratos"
import { AccountsRepository } from "@services/mongoose"
import { recordExceptionInCurrentSpan } from "@services/tracing"

export const updateAccountStatus = async ({
  id: idRaw,
  status,
  updatedByUserId,
  comment,
}: {
  id: string
  status: string
  // Absent for system changes (e.g. the Bridge fraud-recall lock); the comment
  // then names what made the change.
  updatedByUserId?: UserId
  comment?: string
}): Promise<Account | ApplicationError> => {
  const accountsRepo = AccountsRepository()

  const id = checkedToAccountId(idRaw)
  if (id instanceof Error) return id

  const account = await accountsRepo.findById(id)
  if (account instanceof Error) return account

  const statusChecked = checkedAccountStatus(status)
  if (statusChecked instanceof Error) return statusChecked

  const previousStatus = account.status
  const accessWasEnded = ACCESS_ENDED_STATUSES.includes(previousStatus)
  const endsAccess = ACCESS_ENDED_STATUSES.includes(statusChecked)

  // Before a lock is lifted, delete what survived it: a sign-in that raced the
  // lock, or sessions never deleted because Kratos was down or the lock was
  // written straight to the database. They are refused only while it is locked,
  // so an account thief would be back in. An unlock that cannot do this fails and
  // can be tried again.
  if (accessWasEnded && !endsAccess) {
    const revoked = await revokeAllSessions(account.kratosUserId)
    if (revoked instanceof Error) return revoked
  }

  const updated = await accountsRepo.appendStatus({
    accountId: account.id,
    status: statusChecked,
    updatedByUserId,
    comment,
  })
  if (updated instanceof Error) return updated

  // Tell the owner when their account is locked, and when a lock is lifted.
  // Only on a real transition, so re-saving the same status sends nothing.
  if (statusChecked !== previousStatus) {
    if (statusChecked === AccountStatus.Locked) {
      notifySecurityEvent({
        userId: updated.kratosUserId,
        kind: SecurityNotificationKind.AccountLocked,
      })
    } else if (
      previousStatus === AccountStatus.Locked &&
      statusChecked === AccountStatus.Active
    ) {
      notifySecurityEvent({
        userId: updated.kratosUserId,
        kind: SecurityNotificationKind.AccountUnlocked,
      })
    }
  }

  // Locking or closing also signs the account out everywhere, after the status is
  // saved. Best effort: sessionPublicContext refuses the account's sessions
  // anyway, so a Kratos fault must not turn a saved lock into a reported failure.
  if (endsAccess) {
    const revoked = await revokeAllSessions(updated.kratosUserId)
    if (revoked instanceof Error) {
      recordExceptionInCurrentSpan({
        error: revoked,
        level: ErrorLevel.Critical,
        fallbackMsg: "could not delete the sessions of a locked or closed account",
        attributes: { accountId: updated.id },
      })
    }
  }

  return updated
}
