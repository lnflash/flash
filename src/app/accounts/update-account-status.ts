import { AccountStatus, checkedAccountStatus, checkedToAccountId } from "@domain/accounts"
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
  account.statusHistory = (account.statusHistory ?? []).concat({
    status: statusChecked,
    updatedByUserId,
    comment,
  })
  const updated = await accountsRepo.update(account)
  if (updated instanceof Error) return updated

  // A lock also signs the account out everywhere. After the status is saved, so a
  // sign-in racing the lock is either refused or has its session deleted here.
  // Best effort: sessionPublicContext refuses a locked account's session anyway,
  // so a Kratos fault must not turn a saved lock into a reported failure.
  if (statusChecked === AccountStatus.Locked) {
    const revoked = await revokeAllSessions(updated.kratosUserId)
    if (revoked instanceof Error) {
      recordExceptionInCurrentSpan({
        error: revoked,
        level: ErrorLevel.Critical,
        fallbackMsg: "could not delete the sessions of a locked account",
        attributes: { accountId: updated.id },
      })
    }
  }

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

  return updated
}
