import { InvalidFlowId, InvalidTotpCode } from "@domain/errors"

import { isAxiosError } from "axios"

import { AuthenticationKratosError, UnknownKratosError } from "./errors"
import { kratosAdmin, kratosPublic, toDomainSession } from "./private"

export * from "./auth-phone-no-password"
export * from "./auth-email-no-password"
export * from "./auth-username-password-deviceid"
export * from "./cron"
export * from "./errors"
export * from "./identity"
export * from "./totp"
export * from "./schema"

export const UuidRegex =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

export const checkedToEmailRegistrationId = (
  flow: string,
): EmailRegistrationId | ValidationError => {
  if (!flow.match(UuidRegex)) {
    return new InvalidFlowId(flow)
  }
  return flow as EmailRegistrationId
}

export const checkedToTotpRegistrationId = (
  flow: string,
): TotpRegistrationId | ValidationError => {
  if (!flow.match(UuidRegex)) {
    return new InvalidFlowId(flow)
  }
  return flow as TotpRegistrationId
}

export const checkedToEmailLoginId = (flow: string): EmailLoginId | ValidationError => {
  if (!flow.match(UuidRegex)) {
    return new InvalidFlowId(flow)
  }
  return flow as EmailLoginId
}

export const checkedToTotpCode = (totpCode: string): TotpCode | ValidationError => {
  if (totpCode.length !== 6) {
    return new InvalidTotpCode(totpCode)
  }
  return totpCode as TotpCode
}

export const checkedToAuthToken = (value: string) => {
  // 32 is the length of a session token in kratos v11
  // 39 is the length of a session token in kratos v13
  if (value.length !== 32 && value.length !== 39) {
    return "Invalid value for AuthToken"
  }

  return value as AuthToken
}

export const validateKratosToken = async (
  authToken: AuthToken,
): Promise<ValidateKratosTokenResult | KratosError> => {
  let session: Session

  try {
    const { data } = await kratosPublic.toSession({ xSessionToken: authToken })
    session = toDomainSession(data)
  } catch (err) {
    if (err instanceof Error && err.message === "Request failed with status code 401") {
      return new AuthenticationKratosError(err.message)
    }
    return new UnknownKratosError(err)
  }

  // TODO: should return aal level also
  return {
    kratosUserId: session.identity.id,
    session,
  }
}

export const validateKratosCookie = async (
  cookie: string,
): Promise<ValidateKratosTokenResult | KratosError> => {
  let session: Session

  try {
    const { data } = await kratosPublic.toSession({ cookie })
    session = toDomainSession(data)
  } catch (err) {
    if (err instanceof Error && err.message === "Request failed with status code 401") {
      return new AuthenticationKratosError(err.message)
    }
    return new UnknownKratosError(err)
  }

  // TODO: should return aal level also
  return {
    kratosUserId: session.identity.id,
    session,
  }
}

export const listSessions = async (userId: UserId): Promise<Session[] | KratosError> => {
  try {
    const res = await kratosAdmin.listIdentitySessions({ id: userId })
    if (res.data === null) return []
    const data = res.data as KratosSession[]
    return data.map(toDomainSession)
  } catch (err) {
    return new UnknownKratosError(err)
  }
}

// A lock waits for this, so a Kratos that hangs must not hold it up.
const REVOKE_SESSIONS_TIMEOUT_MS = 5_000

// Ends every session of an identity: the tokens stop working at the gateway on
// the next request. Kratos answers 404 when there was no session to delete.
export const revokeAllSessions = async (userId: UserId): Promise<true | KratosError> => {
  try {
    await kratosAdmin.deleteIdentitySessions(
      { id: userId },
      { timeout: REVOKE_SESSIONS_TIMEOUT_MS },
    )
    return true
  } catch (err) {
    if (isAxiosError(err) && err.response?.status === 404) return true
    return new UnknownKratosError(err)
  }
}
