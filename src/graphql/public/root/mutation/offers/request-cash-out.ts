import { AbuseStrikeReasons, recordAbuseStrike } from "@app/accounts/record-abuse-strike"
import { isApiKeySessionId } from "@domain/api-keys"
import CashoutManager from "@app/offers/CashoutManager"
import { Cashout } from "@config"
import { NotImplementedError } from "@domain/errors"
import { isMadeUpUuid } from "@domain/shared"
import { mapToGqlErrorList } from "@graphql/error-map"
import { GT } from "@graphql/index"
import CashoutOffer from "@graphql/public/types/object/cashout-offer"
import IError from "@graphql/shared/types/abstract/error"
import USDCentsScalar from "@graphql/shared/types/scalar/usd-cents"
import WalletId from "@graphql/shared/types/scalar/wallet-id"
import dedent from "dedent"

const RequestCashoutInput = GT.Input({
  name: "RequestCashoutInput",
  fields: () => ({
    walletId: {
      type: GT.NonNull(WalletId),
      description: "ID for a USD wallet belonging to the current user.",
    },
    amount: {
      type: GT.NonNull(USDCentsScalar),
      description: "Amount in USD cents.",
    },
    bankAccountId: {
      type: GT.NonNull(GT.ID),
      description: "ERPNext bank account identifier to receive the cashout.",
    },
  }),
})

const RequestCashoutResponse = GT.Object({
  name: "RequestCashoutResponse",
  fields: () => ({
    errors: {
      type: GT.NonNullList(IError),
    },
    offer: {
      type: CashoutOffer,
    },
  }),
})

const RequestCashoutMutation = GT.Field({
  description: dedent`Returns an offer from Flash for a user to withdraw from their USD wallet (denominated in cents).
  The user can review this offer and then execute the withdrawal by calling the initiateCashout mutation.`,
  args: {
    input: { type: GT.NonNull(RequestCashoutInput) },
  },
  type: GT.NonNull(RequestCashoutResponse),
  extensions: {
    complexity: 120,
  },
  resolve: async (_, args, { domainAccount, sessionId }: GraphQLPublicContextAuth) => {
    if (!Cashout.Enabled) return new NotImplementedError("Cashout feature is not enabled")
    if (!domainAccount) throw new Error("Authentication required")

    const { walletId, amount, bankAccountId } = args.input
    for (const input of [walletId, amount, bankAccountId]) {
      if (input instanceof Error) {
        return { errors: [{ message: input.message }] }
      }
    }

    const offer = await CashoutManager.createOffer(
      walletId,
      amount,
      bankAccountId,
      domainAccount.id,
    )
    if (offer instanceof Error) {
      // ERPNext bank account names are not UUIDs, so only a made-up UUID is
      // certain to be hand-written; it counts towards the abuse auto-lock.
      // Fired, not awaited.
      if (isMadeUpUuid(bankAccountId)) {
        recordAbuseStrike({
          accountId: domainAccount.id,
          reason: AbuseStrikeReasons.forgedId,
          maxMode: isApiKeySessionId(sessionId) ? "log-only" : undefined,
        })
      }
      return { errors: mapToGqlErrorList(offer) }
    }

    return {
      errors: [],
      offer,
    }
  },
})

export default RequestCashoutMutation
