import { wasLockedWhenAccessEnded } from "@domain/accounts/primitives"
import { CouldNotFindError, InactiveAccountError } from "@domain/errors"

import { AccountsRepository, UsersRepository } from "@services/mongoose"
import { addAttributesToCurrentSpan } from "@services/tracing"

/**
 * A number still attached to a locked account is refused at sign-in. A number
 * REMOVED from the account (email added, then phone deleted, or the account
 * closed) is unknown to Kratos and would pass as a new user, so a lock could be
 * escaped by freeing the number first. Called wherever a number is about to be
 * attached to an identity.
 *
 * A number freed by an account that was never locked stays usable: a customer
 * who deleted their account may come back.
 */
export const refusePhoneReleasedByLockedAccount = async (
  phone: PhoneNumber,
): Promise<true | ApplicationError> => {
  const previousHolders = await UsersRepository().listByDeletedPhone(phone)
  if (previousHolders instanceof Error) return previousHolders

  const accountsRepo = AccountsRepository()
  for (const { id } of previousHolders) {
    const account = await accountsRepo.findByUserId(id)
    if (account instanceof CouldNotFindError) continue
    if (account instanceof Error) return account
    if (wasLockedWhenAccessEnded(account)) {
      addAttributesToCurrentSpan({ "login.refusedPhoneOfLockedAccount": true })
      return new InactiveAccountError("Account is inactive.")
    }
  }

  return true
}
