import { getVirtualCardState } from "@app/virtual-card"
import { mapError } from "@graphql/error-map"
import { GT } from "@graphql/index"
import { VirtualCardState } from "@graphql/public/types/object/virtual-card"

const virtualCard = GT.Field({
  type: GT.NonNull(VirtualCardState),
  resolve: async (_, __, { domainAccount }: GraphQLPublicContextAuth) => {
    const result = await getVirtualCardState(domainAccount)
    // A query has no payload to carry errors: throw the mapped Apollo error, so the
    // stable code reaches the app in extensions.code.
    if (result instanceof Error) {
      throw mapError(result)
    }

    return result
  },
})

export default virtualCard
