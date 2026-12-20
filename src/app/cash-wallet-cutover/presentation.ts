import { WalletCurrency } from "@domain/shared"
import { WalletType } from "@domain/wallets"

import { CashWalletCutoverDecision } from "./guard"
import {
  CashWalletMissingLegacyUsdWalletError,
  CashWalletMissingUsdtWalletError,
} from "./errors"

export type CashWalletPresentationResult = {
  wallets: Wallet[]
  defaultWalletId: WalletId
  legacyUsdWallet?: Wallet
  activeSettlementWallet: Wallet
}

export const resolveCashWalletPresentation = ({
  decision,
  wallets,
}: {
  decision: CashWalletCutoverDecision
  wallets: Wallet[]
}): CashWalletPresentationResult | ApplicationError => {
  const legacyUsdWallet = wallets.find((wallet) => wallet.currency === WalletCurrency.Usd)
  const usdtWallet = wallets.find((wallet) => wallet.currency === WalletCurrency.Usdt)
  const nonCashWallets = wallets.filter(
    (wallet) =>
      wallet.currency !== WalletCurrency.Usd && wallet.currency !== WalletCurrency.Usdt,
  )

  if (decision.presentation === "usdt") {
    if (!usdtWallet) return new CashWalletMissingUsdtWalletError()

    return {
      wallets: [...nonCashWallets, usdtWallet],
      defaultWalletId: usdtWallet.id,
      legacyUsdWallet,
      activeSettlementWallet: usdtWallet,
    }
  }

  if (!legacyUsdWallet) return new CashWalletMissingLegacyUsdWalletError()

  if (decision.presentation === "legacy_usd_compat") {
    if (!usdtWallet) return new CashWalletMissingUsdtWalletError()

    return {
      wallets: [...nonCashWallets, legacyUsdWallet],
      defaultWalletId: legacyUsdWallet.id,
      legacyUsdWallet,
      activeSettlementWallet: usdtWallet,
    }
  }

  return {
    wallets: [...nonCashWallets, legacyUsdWallet],
    defaultWalletId: legacyUsdWallet.id,
    legacyUsdWallet,
    activeSettlementWallet: legacyUsdWallet,
  }
}

const cashWalletHistoryWalletIds = ({
  selectedWalletIds,
  presentation,
}: {
  selectedWalletIds: WalletId[]
  presentation: CashWalletPresentationResult
}): WalletId[] => {
  const { legacyUsdWallet, activeSettlementWallet } = presentation
  if (!legacyUsdWallet) return Array.from(new Set(selectedWalletIds))

  const cashWalletIds = new Set([legacyUsdWallet.id, activeSettlementWallet.id])

  return Array.from(
    new Set(
      selectedWalletIds.flatMap((walletId) =>
        cashWalletIds.has(walletId)
          ? [activeSettlementWallet.id, legacyUsdWallet.id]
          : [walletId],
      ),
    ),
  )
}

export const cashWalletHistoryWalletIdsForPresentation = ({
  walletIds,
  presentation,
}: {
  walletIds?: WalletId[]
  presentation: CashWalletPresentationResult
}): WalletId[] => {
  const selectedWalletIds = walletIds ?? presentation.wallets.map((wallet) => wallet.id)

  return cashWalletHistoryWalletIds({ selectedWalletIds, presentation })
}

export const cashWalletHistoryWalletsForPresentation = ({
  wallets,
  presentation,
}: {
  wallets: Wallet[]
  presentation: CashWalletPresentationResult
}): Wallet[] => {
  const historyWalletIds = cashWalletHistoryWalletIds({
    selectedWalletIds: wallets.map((wallet) => wallet.id),
    presentation,
  })

  const walletById = new Map(
    [
      ...presentation.wallets,
      presentation.legacyUsdWallet,
      presentation.activeSettlementWallet,
      ...wallets,
    ]
      .filter((wallet): wallet is Wallet => Boolean(wallet))
      .map((wallet) => [wallet.id, wallet]),
  )

  return historyWalletIds
    .map((walletId) => walletById.get(walletId))
    .filter((wallet): wallet is Wallet => Boolean(wallet))
}

/**
 * The default wallet a client should see for the account: the stored choice
 * when it is the account's external (self-custody Bitcoin) wallet, otherwise
 * the presented cash wallet.
 *
 * Only the client-facing reads use this (`defaultWalletId` on the account and
 * the public `accountDefaultWallet`, which resolves Lightning addresses). The
 * cash presentation's `defaultWalletId` stays the cash wallet, because POS,
 * history and settlement paths compare against it and must not follow a
 * Bitcoin choice. A stored id that is not an external wallet of the account
 * (a cash wallet id from before the cutover, a removed wallet) falls back to
 * cash, as it always did.
 */
export const clientDefaultWalletId = ({
  storedDefaultWalletId,
  presentation,
}: {
  storedDefaultWalletId: WalletId | undefined
  presentation: CashWalletPresentationResult
}): WalletId => {
  const chosen = presentation.wallets.find(
    (wallet) =>
      wallet.id === storedDefaultWalletId && wallet.type === WalletType.External,
  )
  return chosen ? chosen.id : presentation.defaultWalletId
}
