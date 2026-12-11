import { testAddMoney } from "@app/virtual-card"
import { mapAndParseErrorForGqlResponse } from "@graphql/error-map"
import { GT } from "@graphql/index"
import { VirtualCardTestMoneyInput } from "@graphql/public/types/input/virtual-card-inputs"
import { VirtualCardPayload } from "@graphql/public/types/payload/virtual-card-payloads"

const virtualCardTestAddMoney = GT.Field({
  type: GT.NonNull(VirtualCardPayload),
  args: {
    input: { type: GT.NonNull(VirtualCardTestMoneyInput) },
  },
  resolve: async (
    _,
    { input }: { input: { amountCents: number } },
    { domainAccount }: GraphQLPublicContextAuth,
  ) => {
    const result = await testAddMoney({
      account: domainAccount,
      amountCents: input.amountCents,
    })
    if (result instanceof Error) {
      return { errors: [mapAndParseErrorForGqlResponse(result)] }
    }

    return { errors: [], state: result }
  },
})

export default virtualCardTestAddMoney
