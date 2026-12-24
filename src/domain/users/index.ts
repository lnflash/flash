import {
  InvalidDeviceId,
  InvalidEmailAddress,
  InvalidIdentityPassword,
  InvalidIdentityUsername,
  InvalidLanguageError,
  InvalidPhoneNumber,
} from "@domain/errors"
import Firebase from "@services/notifications/firebase"

import { NotificationsServiceError } from "@domain/notifications"
import { ValidationError } from "@domain/shared"

import { Languages } from "./languages"

export * from "./email-domain"
export * from "./phone-metadata-authorizer"
export * from "./phone-metadata-validator"

// TODO: we could be using https://gitlab.com/catamphetamine/libphonenumber-js#readme
// for a more precise "regex"
const PhoneNumberRegex = /^\+\d{7,14}$/i // FIXME {7,14} to be refined

const EmailAddressRegex = /^[\w-.+]+@([\w-]+\.)+[\w-]{2,4}$/i

const UuidRegex =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

export const checkedToPhoneNumber = (
  phoneNumber: string,
): PhoneNumber | ValidationError => {
  if (!phoneNumber.match(PhoneNumberRegex)) {
    return new InvalidPhoneNumber(phoneNumber)
  }
  return phoneNumber as PhoneNumber
}

export const checkedToEmailAddress = (
  emailAddress: string,
): EmailAddress | ValidationError => {
  if (!emailAddress.match(EmailAddressRegex)) {
    return new InvalidEmailAddress(emailAddress)
  }
  return emailAddress as EmailAddress
}

export const checkedToLanguage = (
  language: string,
): UserLanguageOrEmpty | ValidationError => {
  if (language === "DEFAULT" || language === "") return "" as UserLanguageOrEmpty
  if (Languages.includes(language)) return language as UserLanguageOrEmpty
  return new InvalidLanguageError()
}

export const checkedToDeviceToken = async (
  token: string,
): Promise<DeviceToken | ValidationError> => {
  const r = await Firebase.isDeviceTokenValid(token)
  if (r instanceof NotificationsServiceError) return new ValidationError(r)
  else if (!r) return new ValidationError("FCM token is not valid.")
  else return token as DeviceToken
}

// https://github.com/react-native-device-info/react-native-device-info#getuniqueid
export const checkedToDeviceId = (
  deviceId: string | undefined,
): DeviceId | ValidationError => {
  if (!deviceId) return new InvalidDeviceId("no input")
  if (deviceId.length > 38) {
    return new InvalidDeviceId(deviceId)
  }
  return deviceId as DeviceId
}

export const checkedToIdentityUsername = (
  username: string,
): IdentityUsername | ValidationError => {
  if (!username.match(UuidRegex)) {
    return new InvalidIdentityUsername(username)
  }
  return username as IdentityUsername
}

export const checkedToIdentityPassword = (
  password: string,
): IdentityPassword | ValidationError => {
  if (!password.match(UuidRegex)) {
    return new InvalidIdentityPassword(password)
  }
  return password as IdentityPassword
}

export { Languages }
