import { revealVirtualCard } from "@app/virtual-card"
import { mapAndParseErrorForGqlResponse } from "@graphql/error-map"
import { GT } from "@graphql/index"
import { VirtualCardLinkPayload } from "@graphql/public/types/payload/virtual-card-payloads"

const virtualCardReveal = GT.Field({
  type: GT.NonNull(VirtualCardLinkPayload),
  resolve: async (_, __, { domainAccount }: GraphQLPublicContextAuth) => {
    const result = await revealVirtualCard(domainAccount)
    if (result instanceof Error) {
      return { errors: [mapAndParseErrorForGqlResponse(result)] }
    }

    return { errors: [], url: result.url, expiresAt: result.expiresAt }
  },
})

export default virtualCardReveal
