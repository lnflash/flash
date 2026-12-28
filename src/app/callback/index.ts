import {
  AbuseStrikeMaxMode,
  AbuseStrikeReasons,
  recordAbuseStrike,
} from "@app/accounts/record-abuse-strike"
import { getCallbackServiceConfig } from "@config"
import { InvalidUrlError } from "@domain/callback/errors"
import { baseLogger } from "@services/logger"
import { CallbackService } from "@services/svix"
import { UnknownSvixError } from "@services/svix/errors"
import {
  internalTargetOf,
  isDeliberateInternalUrl,
  validatePublicHttpUrl,
} from "@utils/ssrf-guard"
import { z } from "zod"

export const addEndpoint = async ({
  accountId,
  accountUuid,
  url,
  maxStrikeMode,
}: {
  accountId: AccountId
  accountUuid: AccountUuid
  url: string
  maxStrikeMode?: AbuseStrikeMaxMode
}) => {
  const validationResult = z.string().url().safeParse(url)
  if (!validationResult.success) {
    return new InvalidUrlError(`${url} is invalid`)
  }

  // Only the target is judged here. Plain http stays allowed, as it always was
  // for callbacks, so the guard gets the https form of the same address: it
  // refuses http before it looks the name up. A name that doesn't resolve right
  // now is let through; the callback service does the fetching, not this pod.
  const checked = await validatePublicHttpUrl(url.replace(/^http:/i, "https:"))
  if (internalTargetOf(checked)) {
    baseLogger.warn(
      { err: checked, accountId },
      "addEndpoint: refused a callback address inside our own network",
    )
    // A developer can type localhost or a LAN address by mistake, so those are
    // counted and reported but never lock by themselves. Our cluster names,
    // the cloud metadata address and an IP address in disguise (0x7f000001) are
    // only typed on purpose, and lock at once. Fired, not awaited.
    const deliberate = isDeliberateInternalUrl(url)
    recordAbuseStrike({
      accountId,
      reason: deliberate
        ? AbuseStrikeReasons.internalService
        : AbuseStrikeReasons.internalTarget,
      maxMode: deliberate ? maxStrikeMode : "log-only",
    })
    return new InvalidUrlError("The callback address must be a public one")
  }

  const callbackService = CallbackService(getCallbackServiceConfig())
  const res = await callbackService.addEndpoint({ accountUuid, url })

  if (res instanceof Error) return res
  if (!res) throw new UnknownSvixError("CallbackService not configured")

  // Without it the receiver cannot tell our calls from anyone else's. The
  // endpoint exists either way, so a failed read is reported as a missing secret
  // rather than as a failed add, which would invite a second endpoint.
  const signingSecret = await callbackService.getEndpointSecret({
    accountUuid,
    endpointId: res.id,
  })
  if (signingSecret instanceof Error) {
    baseLogger.error(
      { err: signingSecret, accountId, endpointId: res.id },
      "addEndpoint: could not read the endpoint's signing secret",
    )
    return { id: res.id }
  }

  return { id: res.id, signingSecret: signingSecret ?? undefined }
}

export const listEndpoints = async (accountUuid: AccountUuid) => {
  const callbackService = CallbackService(getCallbackServiceConfig())
  const res = await callbackService.listEndpoints(accountUuid)

  if (res instanceof Error) return res
  return res
}

export const deleteEndpoint = async ({
  accountUuid,
  id,
}: {
  accountUuid: AccountUuid
  id: string
}) => {
  const callbackService = CallbackService(getCallbackServiceConfig())
  const success = await callbackService.deleteEndpoint({ accountUuid, endpointId: id })

  if (success instanceof Error) return success
  return success
}
