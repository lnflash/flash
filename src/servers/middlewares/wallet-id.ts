import { GraphQLResolveInfo, GraphQLFieldResolver } from "graphql"

import { Accounts } from "@app"
import {
  AbuseStrikeReason,
  AbuseStrikeReasons,
  recordAbuseStrike,
} from "@app/accounts/record-abuse-strike"
import { isApiKeySessionId } from "@domain/api-keys"
import { mapError } from "@graphql/error-map"
import { mutationFields, queryFields } from "@graphql/public"
import { InvalidAccountError, InvalidWalletForAccountError } from "@domain/accounts"
import { CouldNotFindWalletFromIdError, InvalidWalletId } from "@domain/errors"

type InputArgs = Record<"input", Record<string, unknown>>

// Wallet-level mutations that move money out of the wallet they name. The apps
// only ever name the caller's own wallets with ids the server minted, so on
// these a malformed walletId is a hand-written request and counts towards the
// abuse auto-lock, and another account's wallet locks the caller on the first
// try (docs/abuse-auto-lock.md).
// A well-formed id that matches no wallet is refused without a strike.
export const MoneyMovingWalletMutations: ReadonlySet<string> = new Set([
  "intraLedgerPaymentSend",
  "intraLedgerUsdPaymentSend",
  "lnInvoicePaymentSend",
  "lnNoAmountInvoicePaymentSend",
  "lnNoAmountUsdInvoicePaymentSend",
  "lnurlPaymentSend",
  "onChainPaymentSend",
  "onChainUsdPaymentSend",
  "onChainUsdPaymentSendAsBtcDenominated",
  "onChainPaymentSendAll",
  "requestCashout",
  "initiateCashout",
])

// Not awaited: `recordAbuseStrike` never rejects, and its Redis and Mongo work
// must not sit in front of the refusal.
const strike = (
  context: GraphQLPublicContextAuth,
  info: GraphQLResolveInfo | undefined,
  reason: AbuseStrikeReason,
) => {
  if (info?.parentType?.name !== "Mutation") return
  if (!MoneyMovingWalletMutations.has(info.fieldName)) return
  if (!context || !("domainAccount" in context) || !context.domainAccount) return
  recordAbuseStrike({
    accountId: context.domainAccount.id,
    reason,
    // An API-key caller is a script that may retry a mistyped id: count and
    // report, never lock. Another account's wallet is no typing mistake, so
    // that one locks whoever sent it (docs/abuse-auto-lock.md).
    maxMode:
      reason === AbuseStrikeReasons.forgedId && isApiKeySessionId(context.sessionId)
        ? "log-only"
        : undefined,
  })
}

const validateWalletId = async (
  resolve: GraphQLFieldResolver<unknown, GraphQLPublicContextAuth>,
  parent: unknown,
  args: unknown,
  context: GraphQLPublicContextAuth,
  info: GraphQLResolveInfo,
) => {
  const { walletId } = (args as InputArgs).input || args || {}
  if (!walletId) return mapError(new InvalidWalletId())
  if (walletId instanceof Error) {
    // The WalletId scalar refused it: not a UUID, or the all-zero UUID.
    strike(context, info, AbuseStrikeReasons.forgedId)
    return walletId
  }

  if (!("domainAccount" in context) || !context.domainAccount) {
    return mapError(new InvalidAccountError())
  }

  const hasPermissions = await Accounts.hasPermissions(
    context.domainAccount.id,
    walletId as WalletId,
  )
  if (hasPermissions instanceof CouldNotFindWalletFromIdError) {
    // Same answer as for another account's wallet, so that a refusal does not
    // say whether the id exists.
    return mapError(new InvalidWalletForAccountError())
  }
  if (hasPermissions instanceof Error) {
    return mapError(hasPermissions)
  }
  if (!hasPermissions) {
    strike(context, info, AbuseStrikeReasons.foreignWalletSend)
    return mapError(new InvalidWalletForAccountError())
  }

  return resolve(parent, args, context, info)
}

const validateWalletIdQuery = async (
  resolve: GraphQLFieldResolver<unknown, GraphQLPublicContextAuth>,
  parent: unknown,
  args: unknown,
  context: GraphQLPublicContextAuth,
  info: GraphQLResolveInfo,
) => {
  const result = await validateWalletId(resolve, parent, args, context, info)
  if (result instanceof Error) throw result
  return result
}

const validateWalletIdMutation = async (
  resolve: GraphQLFieldResolver<unknown, GraphQLPublicContextAuth>,
  parent: unknown,
  args: unknown,
  context: GraphQLPublicContextAuth,
  info: GraphQLResolveInfo,
) => {
  const result = await validateWalletId(resolve, parent, args, context, info)
  if (result instanceof Error) return { errors: [{ message: result.message }] }
  return result
}

// Placed here because 'GraphQLFieldResolver' not working from .d.ts file
type ValidateWalletIdFn = (
  resolve: GraphQLFieldResolver<unknown, GraphQLPublicContextAuth>,
  parent: unknown,
  args: unknown,
  context: GraphQLPublicContextAuth,
  info: GraphQLResolveInfo,
) => Promise<unknown>

const walletIdQueryFields: { [key: string]: ValidateWalletIdFn } = {}
for (const key of Object.keys(queryFields.authed.atWalletLevel)) {
  walletIdQueryFields[key] = validateWalletIdQuery
}

const walletIdMutationFields: { [key: string]: ValidateWalletIdFn } = {}
for (const key of Object.keys(mutationFields.authed.atWalletLevel)) {
  walletIdMutationFields[key] = validateWalletIdMutation
}

export const walletIdMiddleware = {
  Query: walletIdQueryFields,
  Mutation: walletIdMutationFields,
}
