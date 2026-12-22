import { GT } from "@graphql/index"
import {
  connectionArgs,
  connectionFromPaginatedArray,
  connectionFromTransactionsPage,
  checkedConnectionArgs,
  checkedTransactionsConnectionArgs,
} from "@graphql/connections"
import { normalizePaymentAmount } from "@graphql/shared/root/mutation"
import { mapError } from "@graphql/error-map"

import { Wallets } from "@app"
import { usdtMicrosToUsdCents } from "@app/cash-wallet-cutover"

import {
  USDAmount,
  WalletCurrency as WalletCurrencyDomain,
  USDTAmount,
} from "@domain/shared"
import { WalletType } from "@domain/wallets"

import FractionalCentAmount from "@graphql/public/types/scalar/cent-amount-fraction"

import IWallet from "../abstract/wallet"

import WalletCurrency from "../scalar/wallet-currency"
import SignedAmount from "../scalar/signed-amount"
import OnChainAddress from "../scalar/on-chain-address"

import Lnurl from "../scalar/lnurl"

import { resolveCashWalletHistoryWalletsForWalletObject } from "./cash-wallet-history"
import { getRequestBalanceForWallet } from "./request-balance"
import { TransactionConnection } from "./transaction"
import WalletSplit, { resolveWalletSplits } from "./wallet-split"

const UsdtWallet = GT.Object<Wallet>({
  name: "UsdtWallet",
  description:
    "A wallet belonging to an account which contains a USDT balance and a list of transactions.",
  interfaces: () => [IWallet],
  isTypeOf: (source) => source.currency === WalletCurrencyDomain.Usdt,
  fields: () => ({
    id: {
      type: GT.NonNullID,
    },
    accountId: {
      type: GT.NonNullID,
    },
    walletCurrency: {
      type: GT.NonNull(WalletCurrency),
      resolve: (source) => source.currency,
    },

    lnurlp: {
      type: Lnurl,
      resolve: (source) => source.lnurlp,
    },
    isExternal: {
      type: GT.NonNull(GT.Boolean),
      resolve: (source) => source.type === WalletType.External,
    },

    balance: {
      type: FractionalCentAmount,
      description:
        "USDT balance in US cents as a float (1 USDT = 100 cents). Up to 4 decimal places when backed by USDT; up to 8 if the balance is reported in USD.",
      resolve: async (source, _args, ctx, info) => {
        const balance = await getRequestBalanceForWallet({
          ctx,
          info,
          walletId: source.id,
          currency: source.currency,
        })
        if (balance instanceof Error) {
          throw mapError(balance)
        }
        if (balance instanceof USDTAmount) {
          // Fractional cents (≤4 dp) — whole-cent rounding overstated the
          // balance by up to half a cent; see usdtMicrosToUsdCents.
          const cents = usdtMicrosToUsdCents(balance.asSmallestUnits())
          if (cents instanceof Error) {
            throw mapError(cents)
          }
          return cents
        }
        if (balance instanceof USDAmount) {
          return Number(balance.asCents(8))
        }
        throw mapError(balance)
      },
    },
    pendingIncomingBalance: {
      type: GT.NonNull(SignedAmount),
      description: "An unconfirmed incoming onchain balance.",
      resolve: async (source) => {
        const balanceSats = await Wallets.getPendingOnChainBalanceForWallets([source])
        if (balanceSats instanceof Error) {
          throw mapError(balanceSats)
        }
        return normalizePaymentAmount(balanceSats[source.id]).amount
      },
    },
    transactions: {
      type: TransactionConnection,
      args: connectionArgs,
      resolve: async (source, args, ctx) => {
        const paginationArgs = checkedTransactionsConnectionArgs(args)
        if (paginationArgs instanceof Error) {
          throw paginationArgs
        }

        const wallets = await resolveCashWalletHistoryWalletsForWalletObject({
          source,
          ctx,
        })

        const { result, error } = await Wallets.getTransactionsForWallets({
          wallets,
          paginationArgs,
        })
        if (error instanceof Error) {
          throw mapError(error)
        }

        if (!result?.slice) throw error

        return connectionFromTransactionsPage<IbexTransaction>(result, paginationArgs)
      },
    },
    transactionsByAddress: {
      type: TransactionConnection,
      args: {
        ...connectionArgs,
        address: {
          type: GT.NonNull(OnChainAddress),
          description: "Returns the items that include this address.",
        },
      },
      resolve: async (source, args, ctx) => {
        const paginationArgs = checkedConnectionArgs(args)
        if (paginationArgs instanceof Error) {
          throw paginationArgs
        }

        const { address } = args
        if (address instanceof Error) throw address

        const wallets = await resolveCashWalletHistoryWalletsForWalletObject({
          source,
          ctx,
        })

        const { result, error } = await Wallets.getTransactionsForWalletsByAddresses({
          wallets,
          addresses: [address],
          paginationArgs,
        })
        if (error instanceof Error) {
          throw mapError(error)
        }

        if (!result?.slice) throw error

        return connectionFromPaginatedArray<BaseWalletTransaction>(
          result.slice,
          result.total,
          paginationArgs,
        )
      },
    },
    splits: {
      type: GT.NonNullList(WalletSplit),
      description:
        "Payment split rules on this wallet. Visible only to the wallet's owner.",
      resolve: resolveWalletSplits,
    },
  }),
})

export default UsdtWallet
