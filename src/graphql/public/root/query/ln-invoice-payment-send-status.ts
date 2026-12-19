import dedent from "dedent"

import { getLnSendStatus } from "@app/payments/ln-send-status"

import { InputValidationError } from "@graphql/error"
import { mapError } from "@graphql/error-map"
import { GT } from "@graphql/index"
import PaymentSendPayload from "@graphql/public/types/payload/payment-send"
import LnPaymentRequest from "@graphql/shared/types/scalar/ln-payment-request"
import WalletId from "@graphql/shared/types/scalar/wallet-id"

const LnInvoicePaymentSendStatusInput = GT.Input({
  name: "LnInvoicePaymentSendStatusInput",
  fields: () => ({
    walletId: {
      type: GT.NonNull(WalletId),
      description:
        "Wallet the invoice was paid from. Must belong to the account of the current user.",
    },
    paymentRequest: {
      type: GT.NonNull(LnPaymentRequest),
      description: "The invoice that was paid with lnInvoicePaymentSend.",
    },
  }),
})

const LnInvoicePaymentSendStatusQuery = GT.Field<
  null,
  GraphQLPublicContextAuth,
  {
    input: {
      walletId: WalletId | InputValidationError
      paymentRequest: string | InputValidationError
    }
  }
>({
  extensions: {
    complexity: 120,
  },
  type: GT.NonNull(PaymentSendPayload),
  description: dedent`The current status of a lightning invoice this wallet paid with lnInvoicePaymentSend.
  A send that answered pending can be read again here until it is success or failed.
  Status is null when there is no send of this invoice by this wallet to read.`,
  args: {
    input: { type: GT.NonNull(LnInvoicePaymentSendStatusInput) },
  },
  resolve: async (_, args, { domainAccount }) => {
    const { walletId, paymentRequest } = args.input
    if (walletId instanceof Error) throw walletId
    if (paymentRequest instanceof Error) throw paymentRequest
    if (!domainAccount) throw new Error("Authentication required")

    const status = await getLnSendStatus({ walletId, paymentRequest })
    if (status instanceof Error) throw mapError(status)

    return { errors: [], status: status === null ? null : status.value }
  },
})

export default LnInvoicePaymentSendStatusQuery
