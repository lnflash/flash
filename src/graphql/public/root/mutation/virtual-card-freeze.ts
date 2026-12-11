import { freezeVirtualCard } from "@app/virtual-card"
import { mapAndParseErrorForGqlResponse } from "@graphql/error-map"
import { GT } from "@graphql/index"
import { VirtualCardFreezeInput } from "@graphql/public/types/input/virtual-card-inputs"
import { VirtualCardPayload } from "@graphql/public/types/payload/virtual-card-payloads"

const virtualCardFreeze = GT.Field({
  type: GT.NonNull(VirtualCardPayload),
  args: {
    input: { type: GT.NonNull(VirtualCardFreezeInput) },
  },
  resolve: async (
    _,
    { input }: { input: { frozen: boolean } },
    { domainAccount }: GraphQLPublicContextAuth,
  ) => {
    const result = await freezeVirtualCard({
      account: domainAccount,
      frozen: input.frozen,
    })
    if (result instanceof Error) {
      return { errors: [mapAndParseErrorForGqlResponse(result)] }
    }

    return { errors: [], state: result }
  },
})

export default virtualCardFreeze
