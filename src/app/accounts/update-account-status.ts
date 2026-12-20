import { AccountStatus, checkedAccountStatus, checkedToAccountId } from "@domain/accounts"
import {
  notifySecurityEvent,
  SecurityNotificationKind,
} from "@app/notifications/send-security-notification"
import { AccountsRepository } from "@services/mongoose"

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
