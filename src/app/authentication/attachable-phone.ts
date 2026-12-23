import { parsePhoneNumberFromString } from "libphonenumber-js"

import { wasLockedWhenAccessEnded } from "@domain/accounts/primitives"
import {
  CouldNotFindError,
  InactiveAccountError,
  InvalidPhoneNumber,
} from "@domain/errors"

import { AccountsRepository, UsersRepository } from "@services/mongoose"
import { addAttributesToCurrentSpan } from "@services/tracing"

/**
 * May this number be attached to an identity that does not hold it yet? Called
 * on sign-up, on a device account's upgrade and when a user adds a phone.
 * Support's phone change (app/admin/update-user-phone.ts) is exempt on purpose:
 * it is a person's decision.
 *
 * Two ways around a lock are closed here:
 *
 * - A number still attached to a locked account is refused at sign-in, but one
 *   REMOVED from it (email added, then phone deleted, or the account closed) is
 *   unknown to Kratos and would pass as a new user. A number freed by an account
 *   that was never locked stays usable: a customer who deleted their account may
 *   come back.
 * - Kratos and Mongo match the exact string, while +4407911123456 and
 *   +447911123456 can reach the same SIM. Only the standard spelling may be
 *   attached. Identities that already exist are not affected.
 */
export const checkPhoneIsAttachable = async (
  phone: PhoneNumber,
): Promise<true | ApplicationError> => {
  const parsed = parsePhoneNumberFromString(phone)
  if (parsed && String(parsed.number) !== phone) return new InvalidPhoneNumber(phone)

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
