import { WalletsRepository } from "@services/mongoose"

// The one comparison of a wallet's owner with a caller. The wallet-id
// middleware asks it before a resolver runs, and `authorizeWalletSpend` asks it
// again right before IBEX is told to pay.
export const hasPermissions = async (
  accountId: AccountId,
  walletId: WalletId,
): Promise<boolean | ApplicationError> => {
  const wallet = await WalletsRepository().findById(walletId)
  if (wallet instanceof Error) return wallet

  return accountId === wallet.accountId
}
