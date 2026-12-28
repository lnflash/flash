import { Callback } from "@app"
import { isApiKeySessionId } from "@domain/api-keys"

import { GT } from "@graphql/index"
import { mapAndParseErrorForGqlResponse } from "@graphql/error-map"
import EndpointUrl from "@graphql/public/types/scalar/endpoint-url"
import CallbackEndpointAddPayload from "@graphql/public/types/payload/callback-endpoint-add"

const CallbackEndpointAddInput = GT.Input({
  name: "CallbackEndpointAddInput",
  fields: () => ({
    url: { type: GT.NonNull(EndpointUrl), description: "callback endpoint to be called" },
  }),
})

const CallbackEndpointAdd = GT.Field<
  null,
  GraphQLPublicContextAuth,
  { input: { url: string } }
>({
  extensions: {
    complexity: 120,
  },
  type: GT.NonNull(CallbackEndpointAddPayload),
  args: {
    input: { type: GT.NonNull(CallbackEndpointAddInput) },
  },
  resolve: async (_, args, { domainAccount, sessionId }: GraphQLPublicContextAuth) => {
    const { url } = args.input

    const result = await Callback.addEndpoint({
      accountId: domainAccount.id,
      accountUuid: domainAccount.uuid,
      url,
      maxStrikeMode: isApiKeySessionId(sessionId) ? "log-only" : undefined,
    })

    if (result instanceof Error) {
      return { errors: [mapAndParseErrorForGqlResponse(result)], success: false }
    }

    return {
      errors: [],
      id: result.id,
      signingSecret: result.signingSecret,
    }
  },
})

export default CallbackEndpointAdd
