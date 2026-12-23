import dedent from "dedent"

// import { Wallets } from "@app"

import { GT } from "@graphql/index"
import Memo from "@graphql/shared/types/scalar/memo"
import Minutes from "@graphql/public/types/scalar/minutes"
import WalletId from "@graphql/shared/types/scalar/wallet-id"
import LnInvoicePayload from "@graphql/public/types/payload/ln-invoice"
import { mapAndParseErrorForGqlResponse } from "@graphql/error-map"
import { Wallets } from "@app/index"
import { AbuseStrikeReasons, recordAbuseStrike } from "@app/accounts/record-abuse-strike"
import { isApiKeySessionId } from "@domain/api-keys"
import { InvalidUsdPaymentAmountError } from "@domain/shared"
import { resolveCashWalletMutationWalletIdForAccount } from "@app/cash-wallet-cutover"
import FractionalCentAmount from "@graphql/public/types/scalar/cent-amount-fraction"

const LnUsdInvoiceCreateInput = GT.Input({
  name: "LnUsdInvoiceCreateInput",
  fields: () => ({
    walletId: {
      type: GT.NonNull(WalletId),
      description: "Wallet ID for a USD wallet belonging to the current user.",
    },
    amount: {
      type: GT.NonNull(FractionalCentAmount),
      description: "Amount in USD cents.",
    },
    memo: { type: Memo, description: "Optional memo for the lightning invoice." },
    expiresIn: {
      type: Minutes,
      description: "Optional invoice expiration time in minutes.",
    },
  }),
})

const LnUsdInvoiceCreateMutation = GT.Field<null, GraphQLPublicContextAuth>({
  extensions: {
    complexity: 120,
  },
  type: GT.NonNull(LnInvoicePayload),
  description: dedent`Returns a lightning invoice denominated in satoshis for an associated wallet.
  When invoice is paid the equivalent value at invoice creation will be credited to a USD wallet.
  Expires after 'expiresIn' or 5 minutes (short expiry time because there is a USD/BTC exchange rate
  associated with the amount).`,
  args: {
    input: { type: GT.NonNull(LnUsdInvoiceCreateInput) },
  },
  resolve: async (
    _,
    args,
    { domainAccount, cashWalletClientCapabilities, sessionId },
  ) => {
    const { walletId, amount, memo, expiresIn } = args.input

    for (const input of [walletId, amount, memo, expiresIn]) {
      if (input instanceof Error) {
        return { errors: [{ message: input.message }] }
      }
    }

    const routedWalletId = await resolveCashWalletMutationWalletIdForAccount({
      account: domainAccount,
      walletId,
      client: cashWalletClientCapabilities,
    })
    if (routedWalletId instanceof Error) {
      return { errors: [mapAndParseErrorForGqlResponse(routedWalletId)] }
    }

    const invoice = await Wallets.addInvoiceForSelfForUsdWallet({
      walletId: routedWalletId,
      amount,
      memo,
      expiresIn,
    })

    if (invoice instanceof Error) {
      // The apps cannot ask for a negative amount, so it counts towards the
      // abuse auto-lock. Only once addInvoiceForSelf has refused it, which is
      // after its rate limit: a loop must not flood the ops feed. Fired, not
      // awaited. Zero is not struck: it gets an invoice of open amount.
      if (invoice instanceof InvalidUsdPaymentAmountError) {
        recordAbuseStrike({
          accountId: domainAccount.id,
          reason: AbuseStrikeReasons.invalidInvoiceAmount,
          maxMode: isApiKeySessionId(sessionId) ? "log-only" : undefined,
        })
      }
      return { errors: [mapAndParseErrorForGqlResponse(invoice)] }
    }

    return {
      errors: [],
      invoice,
    }
  },
})

export default LnUsdInvoiceCreateMutation
