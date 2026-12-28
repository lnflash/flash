import { ApplicationIn, Svix } from "svix"

import { baseLogger } from "@services/logger"

import {
  addAttributesToCurrentSpan,
  wrapAsyncFunctionsToRunInSpan,
} from "@services/tracing"

import { SvixError, UnknownSvixError } from "./errors"

function prefixObjectKeys(
  obj: Record<string, string>,
  prefix: string,
): Record<string, string> {
  return Object.keys(obj).reduce(
    (acc, key) => {
      acc[`${prefix}${key}`] = obj[key]
      return acc
    },
    {} as Record<string, string>,
  )
}

export const CallbackService = (config: SvixConfig) => {
  if (!config.secret) {
    const nullFn = async () => {
      baseLogger.warn("CallbackService not configured")
      return
    }
    return {
      sendMessage: nullFn,
      getWebsocketPortal: nullFn,
      addEndpoint: nullFn,
      getEndpointSecret: nullFn,
      listEndpoints: nullFn,
      deleteEndpoint: nullFn,
    }
  }

  const svix = config.endpoint
    ? new Svix(config.secret, { serverUrl: config.endpoint })
    : new Svix(config.secret)

  const getAccountCallbackId = (accountUuid: AccountUuid): AccountCallbackId =>
    `account.${accountUuid}` as AccountCallbackId

  const createApplication = async (accountCallbackId: AccountCallbackId) => {
    try {
      const application: ApplicationIn = {
        name: accountCallbackId,
        uid: accountCallbackId,
      }

      await svix.application.create(application)
    } catch (err) {
      if ((err as SvixError).code === 409) {
        // we create app on the fly, so we are expecting this error and can ignore it
      } else {
        return new UnknownSvixError(err)
      }
    }
  }

  const sendMessage = async ({
    eventType,
    accountUuid,
    payload,
    eventId,
  }: {
    eventType: string
    accountUuid: AccountUuid
    payload: Record<string, string>
    // Names the event, so sending it again (a redelivered webhook) is a no-op.
    eventId?: string
  }) => {
    const accountCallbackId = getAccountCallbackId(accountUuid)
    addAttributesToCurrentSpan({ "callback.application": accountCallbackId })

    try {
      const res = await svix.message.create(accountCallbackId, {
        eventType,
        eventId,
        payload: { ...payload, accountId: accountUuid, eventType },
      })

      const prefixedPayload = prefixObjectKeys(payload, "callback.payload.")
      addAttributesToCurrentSpan({
        ...prefixedPayload,
        ["callback.accountId"]: accountUuid,
        ["callback.eventType"]: eventType,
      })
      baseLogger.info({ res }, `message sent successfully to ${accountCallbackId}`)
      return res
    } catch (err) {
      const { code } = err as SvixError
      // The application is created when an endpoint is added, so without one
      // there is nobody to tell.
      if (code === 404) return
      // This eventId was already sent.
      if (code === 409) return
      return new UnknownSvixError(err)
    }
  }

  // only work for hosted svix
  const getWebsocketPortal = async (accountUuid: AccountUuid) => {
    const accountCallbackId = getAccountCallbackId(accountUuid)

    const res = await createApplication(accountCallbackId)
    if (res instanceof Error) return res

    try {
      const res = await svix.authentication.appPortalAccess(accountCallbackId, {})
      return res
    } catch (err) {
      return new UnknownSvixError(err)
    }
  }

  const addEndpoint = async ({
    accountUuid,
    url,
  }: {
    accountUuid: AccountUuid
    url: string
  }) => {
    const accountCallbackId = getAccountCallbackId(accountUuid)

    const res = await createApplication(accountCallbackId)
    if (res instanceof Error) return res

    try {
      const res = await svix.endpoint.create(accountCallbackId, {
        url,
      })
      return res
    } catch (err) {
      return new UnknownSvixError(err)
    }
  }

  const getEndpointSecret = async ({
    accountUuid,
    endpointId,
  }: {
    accountUuid: AccountUuid
    endpointId: string
  }) => {
    try {
      const { key } = await svix.endpoint.getSecret(
        getAccountCallbackId(accountUuid),
        endpointId,
      )
      return key
    } catch (err) {
      return new UnknownSvixError(err)
    }
  }

  const listEndpoints = async (accountUuid: AccountUuid) => {
    const accountCallbackId = getAccountCallbackId(accountUuid)

    try {
      const res = await svix.endpoint.list(accountCallbackId)
      return res.data.map((endpoint) => ({ id: endpoint.id, url: endpoint.url }))
    } catch (err) {
      // No application: no endpoint was ever added. Looking must not create one.
      if ((err as SvixError).code === 404) return []
      return new UnknownSvixError(err)
    }
  }

  const deleteEndpoint = async ({
    accountUuid,
    endpointId,
  }: {
    accountUuid: AccountUuid
    endpointId: string
  }) => {
    const accountCallbackId = getAccountCallbackId(accountUuid)

    try {
      await svix.endpoint.delete(accountCallbackId, endpointId)
      return true
    } catch (err) {
      return new UnknownSvixError(err)
    }
  }

  return wrapAsyncFunctionsToRunInSpan({
    namespace: "services.callback",
    fns: {
      sendMessage,
      getWebsocketPortal,
      addEndpoint,
      getEndpointSecret,
      listEndpoints,
      deleteEndpoint,
    },
  })
}
