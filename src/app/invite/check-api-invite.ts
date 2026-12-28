import { parsePhoneNumberFromString } from "libphonenumber-js"

import {
  getApiInviteDailyLimit,
  getSmsAuthBlockedCountries,
  getWhatsAppAuthBlockedCountries,
} from "@config"

import { isAuthChannelSupportedForCountry } from "@domain/authentication"
import { InviteMethod } from "@domain/invite"
import { ChannelType } from "@domain/phone-provider"
import { ValidationError } from "@domain/shared"

/**
 * Whether this account may send this invite with an API key, and how many a day.
 *
 * Phone invites only. An invited person is paid on the strength of the invite, and
 * only a phone invite is tied to the person: it can be accepted by the account
 * that verified that number and no other. An email invite is accepted by whoever
 * opens the link.
 */
export const checkApiInvite = ({
  accountId,
  contact,
  method,
}: {
  accountId: AccountId
  contact: string
  method: InviteMethod
}): { dailyLimit: number } | ValidationError => {
  const dailyLimit = getApiInviteDailyLimit(accountId)
  if (dailyLimit === undefined) {
    return new ValidationError(
      "This account is not set up to send invites through the API. Contact Flash support.",
    )
  }

  if (method !== InviteMethod.SMS && method !== InviteMethod.WHATSAPP) {
    return new ValidationError(
      "Invites sent through the API need a phone number: use SMS or WHATSAPP",
    )
  }

  // Nobody can sign up with a number we don't send codes to, so an invite to one
  // is a message paid for nothing.
  const phone = parsePhoneNumberFromString(contact)
  if (!phone?.isValid() || !phone.country) {
    return new ValidationError("Invalid phone number format")
  }
  const canSignUp = isAuthChannelSupportedForCountry({
    countryCode: phone.country as CountryCode,
    channel: method === InviteMethod.WHATSAPP ? ChannelType.Whatsapp : ChannelType.Sms,
    blockedSmsCountries: getSmsAuthBlockedCountries(),
    blockedWhatsAppCountries: getWhatsAppAuthBlockedCountries(),
  })
  if (!canSignUp) {
    return new ValidationError("Flash can't sign up phone numbers from this country")
  }

  return { dailyLimit }
}
