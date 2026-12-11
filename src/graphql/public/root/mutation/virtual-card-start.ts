import { startVirtualCard } from "@app/virtual-card"
import { mapAndParseErrorForGqlResponse } from "@graphql/error-map"
import { GT } from "@graphql/index"
import { VirtualCardStartInput } from "@graphql/public/types/input/virtual-card-inputs"
import { VirtualCardPayload } from "@graphql/public/types/payload/virtual-card-payloads"

const virtualCardStart = GT.Field({
  type: GT.NonNull(VirtualCardPayload),
  args: {
    input: { type: GT.NonNull(VirtualCardStartInput) },
  },
  resolve: async (
    _,
    {
      input,
    }: {
      input: { legalName: string; termsVersion: string; acceptTerms: boolean }
    },
    { domainAccount, ip }: GraphQLPublicContextAuth,
  ) => {
    const result = await startVirtualCard({
      account: domainAccount,
      legalName: input.legalName,
      termsVersion: input.termsVersion,
      acceptTerms: input.acceptTerms,
      ip,
    })
    if (result instanceof Error) {
      return { errors: [mapAndParseErrorForGqlResponse(result)] }
    }

    return { errors: [], state: result }
  },
})

export default virtualCardStart
