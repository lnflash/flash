import { AbuseStrikeReasons, recordAbuseStrike } from "@app/accounts/record-abuse-strike"
import { isApiKeySessionId } from "@domain/api-keys"
import { isMadeUpUuid } from "@domain/shared"
import { GT } from "@graphql/index"
import { mapAndParseErrorForGqlResponse } from "@graphql/error-map"
import IError from "@graphql/shared/types/abstract/error"
import BridgeWithdrawal from "@graphql/public/types/object/bridge-withdrawal"
import { BridgeConfig } from "@config"
import BridgeService from "@services/bridge"
import {
  BridgeDisabledError,
  BridgeAccountLevelError,
  BridgeInvalidAmountError,
  BridgeBelowMinimumWithdrawalError,
} from "@services/bridge/errors"

const BridgeRequestWithdrawalInput = GT.Input({
  name: "BridgeRequestWithdrawalInput",
  fields: () => ({
    amount: { type: GT.NonNull(GT.String) },
    externalAccountId: { type: GT.NonNull(GT.ID) },
  }),
})

const BridgeRequestWithdrawalPayload = GT.Object({
  name: "BridgeRequestWithdrawalPayload",
  fields: () => ({
    errors: { type: GT.NonNullList(IError) },
    withdrawal: { type: BridgeWithdrawal },
  }),
})

const bridgeRequestWithdrawal = GT.Field({
  type: GT.NonNull(BridgeRequestWithdrawalPayload),
  args: {
    input: { type: GT.NonNull(BridgeRequestWithdrawalInput) },
  },
  resolve: async (_, args, { domainAccount, sessionId }: GraphQLPublicContextAuth) => {
    const { amount, externalAccountId } = args.input

    const wellFormed = /^\d+(\.\d{1,6})?$/.test(amount)
    if (!wellFormed || parseFloat(amount) <= 0) {
      // A negative, non-finite or malformed amount is a hand-written request:
      // it counts towards the abuse auto-lock. An exact zero ("0", "0.00") is
      // refused without a strike: a USDT balance in fractional cents can round
      // to "0.00" in the app. Below the minimum or above the balance is
      // something a user types, and is not struck either. Fired, not awaited.
      if (domainAccount && !wellFormed) {
        recordAbuseStrike({
          accountId: domainAccount.id,
          reason: AbuseStrikeReasons.invalidWithdrawalAmount,
          maxMode: isApiKeySessionId(sessionId) ? "log-only" : undefined,
        })
      }
      return {
        errors: [mapAndParseErrorForGqlResponse(new BridgeInvalidAmountError())],
      }
    }

    if (parseFloat(amount) < BridgeConfig.minWithdrawalAmount) {
      return {
        errors: [
          mapAndParseErrorForGqlResponse(
            new BridgeBelowMinimumWithdrawalError(BridgeConfig.minWithdrawalAmount),
          ),
        ],
      }
    }

    if (!BridgeConfig.enabled) {
      return { errors: [mapAndParseErrorForGqlResponse(new BridgeDisabledError())] }
    }

    if (!domainAccount || domainAccount.level <= 0) {
      return { errors: [mapAndParseErrorForGqlResponse(new BridgeAccountLevelError())] }
    }

    const result = await BridgeService.requestWithdrawal(
      domainAccount.id,
      amount,
      externalAccountId,
    )
    if (result instanceof Error) {
      // A made-up external account id is never one the app was given.
      if (isMadeUpUuid(externalAccountId)) {
        recordAbuseStrike({
          accountId: domainAccount.id,
          reason: AbuseStrikeReasons.forgedId,
          maxMode: isApiKeySessionId(sessionId) ? "log-only" : undefined,
        })
      }
      return { errors: [mapAndParseErrorForGqlResponse(result)] }
    }

    return { withdrawal: result, errors: [] }
  },
})

export default bridgeRequestWithdrawal
