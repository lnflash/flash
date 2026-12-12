import { loadStatusOf, loadVirtualCard } from "@app/virtual-card"
import { mapAndParseErrorForGqlResponse } from "@graphql/error-map"
import { GT } from "@graphql/index"
import { VirtualCardLoadInput } from "@graphql/public/types/input/virtual-card-inputs"
import { VirtualCardLoadPayload } from "@graphql/public/types/payload/virtual-card-payloads"

const virtualCardLoad = GT.Field({
  type: GT.NonNull(VirtualCardLoadPayload),
  args: {
    input: { type: GT.NonNull(VirtualCardLoadInput) },
  },
  resolve: async (
    _,
    { input }: { input: { amountCents: number; clientKey: string } },
    { domainAccount }: GraphQLPublicContextAuth,
  ) => {
    const result = await loadVirtualCard({
      account: domainAccount,
      amountCents: input.amountCents,
      clientKey: input.clientKey,
    })
    if (result instanceof Error) {
      return { errors: [mapAndParseErrorForGqlResponse(result)] }
    }

    return {
      errors: [],
      load: {
        id: result.load.loadId,
        amountCents: result.load.amountCents,
        status: loadStatusOf(result.load.state),
        createdAt: result.load.createdAt,
      },
      state: result.state,
    }
  },
})

export default virtualCardLoad
