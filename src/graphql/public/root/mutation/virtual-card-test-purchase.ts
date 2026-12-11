import {
  testPurchase,
  VirtualCardTestMerchant as AppVirtualCardTestMerchant,
} from "@app/virtual-card"
import { mapAndParseErrorForGqlResponse } from "@graphql/error-map"
import { GT } from "@graphql/index"
import { VirtualCardTestPurchaseInput } from "@graphql/public/types/input/virtual-card-inputs"
import { VirtualCardPayload } from "@graphql/public/types/payload/virtual-card-payloads"

const virtualCardTestPurchase = GT.Field({
  type: GT.NonNull(VirtualCardPayload),
  args: {
    input: { type: GT.NonNull(VirtualCardTestPurchaseInput) },
  },
  resolve: async (
    _,
    { input }: { input: { amountCents: number; merchant: AppVirtualCardTestMerchant } },
    { domainAccount }: GraphQLPublicContextAuth,
  ) => {
    const result = await testPurchase({
      account: domainAccount,
      amountCents: input.amountCents,
      merchant: input.merchant,
    })
    if (result instanceof Error) {
      return { errors: [mapAndParseErrorForGqlResponse(result)] }
    }

    return { errors: [], state: result }
  },
})

export default virtualCardTestPurchase
