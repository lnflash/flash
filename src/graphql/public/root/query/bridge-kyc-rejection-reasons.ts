import { GT } from "@graphql/index"
import { mapAndParseErrorForGqlResponse } from "@graphql/error-map"
import { BridgeConfig } from "@config"
import BridgeService from "@services/bridge"
import { BridgeDisabledError } from "@services/bridge/errors"

const bridgeKycRejectionReasons = GT.Field({
  type: GT.List(GT.NonNull(GT.String)),
  description:
    "Why Bridge rejected the identity check for the US dollar account, in words meant for the customer. Null unless `bridgeKycStatus` is `rejected`; empty when Bridge gave no reason.",
  resolve: async (_, __, { domainAccount }: GraphQLPublicContextAuth) => {
    if (!BridgeConfig.enabled) {
      throw mapAndParseErrorForGqlResponse(new BridgeDisabledError())
    }

    if (!domainAccount) return null

    const result = await BridgeService.getKycRejectionReasons(domainAccount.id)
    if (result instanceof Error) {
      throw mapAndParseErrorForGqlResponse(result)
    }

    return result
  },
})

export default bridgeKycRejectionReasons
