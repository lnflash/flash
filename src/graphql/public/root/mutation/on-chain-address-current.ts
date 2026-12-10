import { GT } from "@graphql/index"
import { mapAndParseErrorForGqlResponse } from "@graphql/error-map"
import WalletId from "@graphql/shared/types/scalar/wallet-id"
import OnChainAddressPayload from "@graphql/public/types/payload/on-chain-address"
// import { Wallets } from "@app"

// FLASH FORK: import ibex dependencies
import Ibex from "@services/ibex/client"

import { IbexError, ibexErrorLogFields } from "@services/ibex/errors"
import { baseLogger } from "@services/logger"

const OnChainAddressCurrentInput = GT.Input({
  name: "OnChainAddressCurrentInput",
  fields: () => ({
    walletId: { type: GT.NonNull(WalletId) },
  }),
})

const OnChainAddressCurrentMutation = GT.Field({
  extensions: {
    complexity: 120,
  },
  type: GT.NonNull(OnChainAddressPayload),
  args: {
    input: { type: GT.NonNull(OnChainAddressCurrentInput) },
  },
  resolve: async (_, args) => {
    const { walletId } = args.input
    if (walletId instanceof Error) {
      return { errors: [{ message: walletId.message }] }
    }

    // FLASH FORK: use IBEX to create on-chain address
    // const address = await Wallets.getLastOnChainAddress(walletId)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any

    const resp = await Ibex.generateBitcoinAddress(walletId)

    if (resp instanceof IbexError) {
      baseLogger.warn(
        { walletId, ...ibexErrorLogFields(resp) },
        "IBEX could not create an on-chain address",
      )
      return { errors: [mapAndParseErrorForGqlResponse(resp)] }
    }

    return {
      errors: [],
      address: resp.address,
    }
  },
})

export default OnChainAddressCurrentMutation
