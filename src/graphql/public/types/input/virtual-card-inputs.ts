import { GT } from "@graphql/index"
import { VirtualCardTestMerchant } from "@graphql/public/types/scalar/virtual-card-enums"

export const VirtualCardStartInput = GT.Input({
  name: "VirtualCardStartInput",
  fields: () => ({
    legalName: { type: GT.NonNull(GT.String) },
    termsVersion: { type: GT.NonNull(GT.String) },
    acceptTerms: { type: GT.NonNull(GT.Boolean) },
  }),
})

export const VirtualCardFreezeInput = GT.Input({
  name: "VirtualCardFreezeInput",
  fields: () => ({
    frozen: { type: GT.NonNull(GT.Boolean) },
  }),
})

export const VirtualCardLoadInput = GT.Input({
  name: "VirtualCardLoadInput",
  fields: () => ({
    amountCents: { type: GT.NonNull(GT.Int) },
    clientKey: { type: GT.NonNull(GT.String) },
  }),
})

export const VirtualCardTestMoneyInput = GT.Input({
  name: "VirtualCardTestMoneyInput",
  fields: () => ({
    amountCents: { type: GT.NonNull(GT.Int) },
  }),
})

export const VirtualCardTestPurchaseInput = GT.Input({
  name: "VirtualCardTestPurchaseInput",
  fields: () => ({
    amountCents: { type: GT.NonNull(GT.Int) },
    merchant: { type: GT.NonNull(VirtualCardTestMerchant) },
  }),
})
