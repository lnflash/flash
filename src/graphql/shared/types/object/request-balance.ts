import { GraphQLResolveInfo } from "graphql"

import { Wallets } from "@app"

type Balance = Awaited<ReturnType<typeof Wallets.getBalanceForWallet>>

// One set of balance reads per GraphQL request, keyed by its context object.
const requestBalances = new WeakMap<object, Map<string, Promise<Balance>>>()

/**
 * The wallet's live IBEX balance, read once per query however many fields ask
 * for it. Nothing outlives the request. Mutations and subscriptions always read
 * live: money can move between two reads there, and a subscription's context
 * lives as long as its connection.
 */
export const getRequestBalanceForWallet = ({
  ctx,
  info,
  walletId,
  currency,
}: {
  ctx: object | undefined
  info: GraphQLResolveInfo
  walletId: WalletId
  currency: WalletCurrency
}): Promise<Balance> => {
  if (!ctx || info.operation?.operation !== "query") {
    return Wallets.getBalanceForWallet({ walletId, currency })
  }

  let balances = requestBalances.get(ctx)
  if (!balances) {
    balances = new Map()
    requestBalances.set(ctx, balances)
  }

  const key = `${walletId}:${currency}`
  let balance = balances.get(key)
  if (!balance) {
    balance = Wallets.getBalanceForWallet({ walletId, currency })
    balances.set(key, balance)
  }
  return balance
}
