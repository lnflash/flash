import { GT } from "@graphql/index"
import { supportForStaffDesk } from "@services/usdt-send/support"
import type { ArchivedDelivery } from "@app/usdt-send/support"

const Receipt = GT.Object({
  name: "UsdtSupportReceipt",
  fields: () => ({
    receiptId: { type: GT.NonNullID },
    status: { type: GT.NonNull(GT.String) },
    amount: { type: GT.NonNull(GT.String) },
    fee: { type: GT.NonNull(GT.String) },
    total: { type: GT.NonNull(GT.String) },
    openedAt: { type: GT.NonNull(GT.String) },
    message: { type: GT.String },
  }),
})
const Delivery = GT.Input({
  name: "SignedUsdtDeliveryInput",
  fields: () => ({
    body: { type: GT.NonNull(GT.String) },
    timestamp: { type: GT.NonNull(GT.String) },
    signature: { type: GT.NonNull(GT.String) },
    webhookId: { type: GT.NonNull(GT.String) },
  }),
})
export const supportFields = (getService = supportForStaffDesk) => ({
  usdtSupportChecking: GT.Field({
    type: GT.NonNullList(Receipt),
    args: {
      receiptId: { type: GT.ID },
      after: { type: GT.ID },
      replay: { type: GT.Boolean, defaultValue: false },
    },
    resolve: (_, args: { receiptId?: string; after?: string; replay?: boolean }) =>
      getService(args.replay).list(args.after, args.receiptId),
  }),
  usdtSupportResolve: GT.Field<
    null,
    GraphQLAdminContext,
    { receiptId: string; delivery?: ArchivedDelivery; replay?: boolean }
  >({
    type: GT.NonNull(Receipt),
    args: {
      receiptId: { type: GT.NonNullID },
      delivery: { type: Delivery },
      replay: { type: GT.Boolean, defaultValue: false },
    },
    resolve: (_, args, ctx) =>
      getService(args.replay).resolve(args.receiptId, ctx.user.id, args.delivery),
  }),
})
export const { usdtSupportChecking, usdtSupportResolve } = supportFields()
