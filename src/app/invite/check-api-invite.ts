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
import { countriesForCallingCode } from "@domain/users/phone-regions"

/**
 * Whether this account may send this invite with an API key, and how many a day.
 *
 * Links to a phone number only. An invited person is paid on the strength of the
 * invite, and only a phone invite is tied to the person: it can be accepted by the
 * account that verified that number and no other. An email invite is accepted by
 * whoever opens the link. The partner sends the link: Flash has no text message or
 * WhatsApp sender for invites, and a partner's own number is known to its people.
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

  if (method !== InviteMethod.LINK) {
    return new ValidationError(
      "Flash doesn't send invites made through the API: use LINK with a phone number, and send the link yourself",
    )
  }

  // A number that can't sign up can't accept, so the rules here are those of
  // sign-up (request-code.ts, attachable-phone.ts).
  // Some numbers in service, such as +1 738, have no country in the metadata and
  // count as every country with that calling code.
  const phone = parsePhoneNumberFromString(contact)
  const countries = !phone
    ? []
    : phone.country
      ? [phone.country as CountryCode]
      : countriesForCallingCode(phone.countryCallingCode)
  if (!phone?.isPossible() || countries.length === 0) {
    return new ValidationError("Invalid phone number format")
  }

  // The invite is matched on the exact number at sign-up, which only takes the
  // standard spelling.
  if (String(phone.number) !== contact) {
    return new ValidationError(`Write this phone number as ${phone.number}`)
  }

  // The person picks how to get their sign-up code, so one open way is enough. It
  // has to be open for every country the number may belong to, as at sign-up.
  const canSignUp = [ChannelType.Sms, ChannelType.Whatsapp].some((channel) =>
    countries.every((countryCode) =>
      isAuthChannelSupportedForCountry({
        countryCode,
        channel,
        blockedSmsCountries: getSmsAuthBlockedCountries(),
        blockedWhatsAppCountries: getWhatsAppAuthBlockedCountries(),
      }),
    ),
  )
  if (!canSignUp) {
    return new ValidationError("Flash can't sign up phone numbers from this country")
  }

  return { dailyLimit }
}
