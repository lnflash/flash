import dedent from "dedent"

import { Wallets } from "@app"

import { connectionDefinitions } from "@graphql/connections"
import { mapError } from "@graphql/error-map"
import { GT } from "@graphql/index"
import { normalizeDisplayPrice } from "@graphql/shared/root/mutation"

import { checkedToDisplayCurrency } from "@domain/fiat"

import InitiationVia from "../abstract/initiation-via"
import SettlementVia from "../abstract/settlement-via"

import DisplayCurrency from "../scalar/display-currency"
import Memo from "../scalar/memo"
import SignedAmount from "../scalar/signed-amount"
import SignedDisplayMajorAmount from "../scalar/signed-display-amount"
import Timestamp from "../scalar/timestamp"
import TxDirection, { txDirectionValues } from "../scalar/tx-direction"
import TxStatus from "../scalar/tx-status"
import Username from "../scalar/username"
import WalletCurrency from "../scalar/wallet-currency"

import PriceOfOneSettlementMinorUnitInDisplayMinorUnit from "./price-of-one-settlement-minor-unit-in-display-minor-unit"

const Transaction = GT.Object<WalletTransaction>({
  name: "Transaction",
  description: dedent`Give details about an individual transaction.
  Galoy have a smart routing system which is automatically
  settling intraledger when both the payer and payee use the same wallet
  therefore it's possible the transactions is being initiated onchain
  or with lightning but settled intraledger.`,
  fields: () => ({
    id: {
      type: GT.NonNullID,
    },
    flashCounterpartyUsername: {
      type: Username,
      description: dedent`The other Flash user on a Flash-to-Flash Lightning transfer:
        the payer on a receive, the payee on a send. Only set when the link is
        verified from Flash's own records for the signed-in account's wallet;
        null otherwise (external payment, unverifiable or older row, or a
        counterparty without a public username). A row seen for the first time is
        also null while it is looked up; ask again a few seconds later.`,
      resolve: (
        source: WalletTransaction,
        _args: unknown,
        context: { domainAccount?: Account } | undefined,
      ) => {
        const via = source.settlementVia
        if (
          !context?.domainAccount ||
          via?.type !== "lightning" ||
          !via.flashCounterpartyLookup
        )
          return null
        return Wallets.getFlashCounterpartyUsername({
          requestKey: context,
          viewerAccountId: context.domainAccount.id,
          lookup: via.flashCounterpartyLookup,
          // The list never waits for IBEX to name a row.
          waitForProvider: false,
        })
      },
    },
    initiationVia: {
      type: GT.NonNull(InitiationVia),
      description: "From which protocol the payment has been initiated.",
    },
    settlementVia: {
      type: GT.NonNull(SettlementVia),
      description: "To which protocol the payment has settled on.",

      // resolve: async (source, _, { loaders }) => {
      //   const { settlementVia } = source
      //   console.log(`settlementVia = ${JSON.stringify(settlementVia)}`)
      //   // Filter out source.id as OnChainTxHash
      //   if (
      //     settlementVia.type === "onchain" &&
      //     source.id ===
      //       getUuidByString(`${settlementVia.transactionHash}:${settlementVia.vout}`) &&
      //     // If not pending, we would like this to error in the next step with invalid source.id
      //     source.status === DomainTxStatus.Pending
      //   ) {
      //     return settlementVia
      //   }

      //   let result: LedgerTransactionMetadata | undefined | RepositoryError
      //   // Need try-catch because 'load' function throws any errors returned to it from loader function
      //   try {
      //     result = await loaders.txnMetadata.load(source.id)
      //   } catch (err) {
      //     console.log(`result = ${JSON.stringify(result)}`)
      //     result = parseErrorFromUnknown(err)
      //   }
      //   if (result instanceof Error || result === undefined) return settlementVia

      //   const updatedSettlementVia = { ...settlementVia }
      //   for (const key of Object.keys(settlementVia)) {
      //     /* eslint @typescript-eslint/ban-ts-comment: "off" */
      //     // @ts-ignore-next-line no-implicit-any
      //     updatedSettlementVia[key] =
      //       // @ts-ignore-next-line no-implicit-any
      //       result[key] !== undefined ? result[key] : settlementVia[key]
      //   }

      //   return updatedSettlementVia
      // },
    },
    settlementAmount: {
      type: GT.NonNull(SignedAmount),
      description: "Amount of the settlement currency sent or received.",
    },
    settlementFee: {
      type: GT.NonNull(SignedAmount),
    },
    settlementPrice: {
      type: GT.NonNull(PriceOfOneSettlementMinorUnitInDisplayMinorUnit),
      resolve: (source) => {
        const displayCurrency = checkedToDisplayCurrency(
          source.settlementDisplayPrice.displayCurrency,
        )
        if (displayCurrency instanceof Error) throw mapError(displayCurrency)

        const settlementDisplayPrice = normalizeDisplayPrice(
          source.settlementDisplayPrice,
        )

        const formattedAmount = `${
          Number(settlementDisplayPrice.base) /
          10 ** Number(settlementDisplayPrice.offset)
        }`

        return {
          ...settlementDisplayPrice,
          formattedAmount,
          currencyUnit: "MINOR",
        }
      },
      description: "Price in WALLETCURRENCY/SETTLEMENTUNIT at time of settlement.",
    },
    settlementCurrency: {
      type: GT.NonNull(WalletCurrency),
      description: "Wallet currency for transaction.",
    },
    settlementDisplayAmount: {
      type: GT.NonNull(SignedDisplayMajorAmount),
      resolve: (source) => `${source.settlementDisplayAmount}`,
    },
    settlementDisplayFee: {
      type: GT.NonNull(SignedDisplayMajorAmount),
      resolve: (source) => `${source.settlementDisplayFee}`,
    },
    settlementDisplayCurrency: {
      type: GT.NonNull(DisplayCurrency),
      resolve: (source) => source.settlementDisplayPrice.displayCurrency,
    },
    direction: {
      type: GT.NonNull(TxDirection),
      resolve: (source) =>
        source.settlementAmount > 0 ? txDirectionValues.RECEIVE : txDirectionValues.SEND,
    },
    status: {
      type: GT.NonNull(TxStatus),
    },
    memo: {
      type: Memo,
    },
    createdAt: {
      type: GT.NonNull(Timestamp),
    },
  }),
})

export const { connectionType: TransactionConnection } = connectionDefinitions({
  nodeType: Transaction,
})

export default Transaction
