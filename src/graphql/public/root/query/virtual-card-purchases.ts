import { PURCHASE_PAGE_DEFAULT, listVirtualCardPurchases } from "@app/virtual-card"
import { mapError } from "@graphql/error-map"
import { GT } from "@graphql/index"
import { VirtualCardPurchasePage } from "@graphql/public/types/object/virtual-card"

const virtualCardPurchases = GT.Field<
  null,
  GraphQLPublicContextAuth,
  { first?: number | null; after?: string | null }
>({
  type: GT.NonNull(VirtualCardPurchasePage),
  args: {
    first: { type: GT.Int, defaultValue: PURCHASE_PAGE_DEFAULT },
    after: { type: GT.String },
  },
  resolve: async (_, { first, after }, { domainAccount }) => {
    const result = await listVirtualCardPurchases({
      account: domainAccount,
      first: first ?? PURCHASE_PAGE_DEFAULT,
      after: after ?? undefined,
    })
    // As the state query: throw the mapped Apollo error, so the stable code reaches the
    // app in extensions.code.
    if (result instanceof Error) {
      throw mapError(result)
    }

    return result
  },
})

export default virtualCardPurchases
