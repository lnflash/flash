import { issueVirtualCard } from "@app/virtual-card"
import { mapAndParseErrorForGqlResponse } from "@graphql/error-map"
import { GT } from "@graphql/index"
import { VirtualCardPayload } from "@graphql/public/types/payload/virtual-card-payloads"

const virtualCardIssue = GT.Field({
  type: GT.NonNull(VirtualCardPayload),
  resolve: async (_, __, { domainAccount }: GraphQLPublicContextAuth) => {
    const result = await issueVirtualCard(domainAccount)
    if (result instanceof Error) {
      return { errors: [mapAndParseErrorForGqlResponse(result)] }
    }

    return { errors: [], state: result }
  },
})

export default virtualCardIssue
