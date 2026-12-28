import { GT } from "@graphql/index"
import CashWalletCutoverQuery from "@graphql/shared/root/query/cash-wallet-cutover"

import MeQuery from "@graphql/public/root/query/me"
import GlobalsQuery from "@graphql/public/root/query/globals"
import BtcPriceQuery from "@graphql/public/root/query/btc-price"
import CurrencyListQuery from "@graphql/public/root/query/currency-list"
import BtcPriceListQuery from "@graphql/public/root/query/btc-price-list"
import QuizQuestionsQuery from "@graphql/public/root/query/quiz-questions"
import RealtimePriceQuery from "@graphql/public/root/query/realtime-price"
import MobileVersionsQuery from "@graphql/public/root/query/mobile-versions"
import OnChainTxFeeQuery from "@graphql/public/root/query/on-chain-tx-fee-query"
import OnChainUsdTxFeeQuery from "@graphql/public/root/query/on-chain-usd-tx-fee-query"
import OnChainUsdTxFeeAsBtcDenominatedQuery from "@graphql/public/root/query/on-chain-usd-tx-fee-query-as-sats"
import UsernameAvailableQuery from "@graphql/public/root/query/username-available"
import BusinessMapMarkersQuery from "@graphql/public/root/query/business-map-markers"
import AccountDefaultWalletQuery from "@graphql/public/root/query/account-default-wallet"
import AccountDefaultWalletIdQuery from "@graphql/public/root/query/account-default-wallet-id"
import LnInvoicePaymentStatusQuery from "@graphql/public/root/query/ln-invoice-payment-status"
import LnInvoicePaymentSendStatusQuery from "@graphql/public/root/query/ln-invoice-payment-send-status"

import InviteQuery from "@graphql/public/root/query/invite"

import NpubByUserNameQuery from "./root/query/username-npub-query"
import IsFlashNpubQuery from "./root/query/is-flash-npub-query"
import TransactionDetailsQuery from "./root/query/transaction-details"
import LatestAccountUpgradeRequestQuery from "./root/query/account-upgrade-request"
import SupportedBanksQuery from "./root/query/supported-banks"
import BridgeKycStatusQuery from "./root/query/bridge-kyc-status"
import BridgeKycRejectionReasonsQuery from "./root/query/bridge-kyc-rejection-reasons"
import FygaroTopupAllowanceQuery from "./root/query/fygaro-topup-allowance"
import FygaroTopupStatusQuery from "./root/query/fygaro-topup-status"
import BridgeVirtualAccountQuery from "./root/query/bridge-virtual-account"
import BridgeExternalAccountsQuery from "./root/query/bridge-external-accounts"
import BridgeWithdrawalRequestQuery from "./root/query/bridge-withdrawal-request"
import BridgeWithdrawalsQuery from "./root/query/bridge-withdrawals"
import ApiKeysQuery from "./root/query/api-keys"
import InvitePreviewQuery from "./root/query/invite-preview"
import CashoutRateQuery from "./root/query/cashout-rate"
import MyReferralsQuery from "./root/query/my-referrals"
import SearchUsernamesQuery from "./root/query/search-usernames"
import VirtualCardQuery from "./root/query/virtual-card"
import VirtualCardPurchasesQuery from "./root/query/virtual-card-purchases"

import { posOnChain } from "./pos-on-chain"
import { posUsdt } from "./pos-usdt"

export const queryFields = {
  unauthed: {
    posOnChainCheckoutSupported: posOnChain.supported,
    posOnChainCheckoutStatus: posOnChain.status,
    posUsdtCheckoutSupported: posUsdt.supported,
    posUsdtCheckoutStatus: posUsdt.status,
    globals: GlobalsQuery,
    usernameAvailable: UsernameAvailableQuery,
    userDefaultWalletId: AccountDefaultWalletIdQuery, // FIXME: migrate to AccountDefaultWalletId
    accountDefaultWallet: AccountDefaultWalletQuery,
    businessMapMarkers: BusinessMapMarkersQuery,
    currencyList: CurrencyListQuery,
    mobileVersions: MobileVersionsQuery,
    quizQuestions: QuizQuestionsQuery,
    btcPrice: BtcPriceQuery,
    realtimePrice: RealtimePriceQuery,
    btcPriceList: BtcPriceListQuery,
    lnInvoicePaymentStatus: LnInvoicePaymentStatusQuery,
    npubByUsername: NpubByUserNameQuery,
    isFlashNpub: IsFlashNpubQuery,
    supportedBanks: SupportedBanksQuery,
    cashWalletCutover: CashWalletCutoverQuery,
    invitePreview: InvitePreviewQuery,
  },
  authed: {
    atAccountLevel: {
      me: MeQuery,
      transactionDetails: TransactionDetailsQuery,
      latestAccountUpgradeRequest: LatestAccountUpgradeRequestQuery,
      bridgeKycStatus: BridgeKycStatusQuery,
      bridgeKycRejectionReasons: BridgeKycRejectionReasonsQuery,
      fygaroTopupAllowance: FygaroTopupAllowanceQuery,
      fygaroTopupStatus: FygaroTopupStatusQuery,
      bridgeVirtualAccount: BridgeVirtualAccountQuery,
      bridgeExternalAccounts: BridgeExternalAccountsQuery,
      bridgeWithdrawalRequest: BridgeWithdrawalRequestQuery,
      bridgeWithdrawals: BridgeWithdrawalsQuery,
      apiKeys: ApiKeysQuery,
      cashoutRate: CashoutRateQuery,
      myReferrals: MyReferralsQuery,
      invite: InviteQuery,
      searchUsernames: SearchUsernamesQuery,
      virtualCard: VirtualCardQuery,
      virtualCardPurchases: VirtualCardPurchasesQuery,
    },
    atWalletLevel: {
      onChainTxFee: OnChainTxFeeQuery,
      onChainUsdTxFee: OnChainUsdTxFeeQuery,
      onChainUsdTxFeeAsBtcDenominated: OnChainUsdTxFeeAsBtcDenominatedQuery,
      lnInvoicePaymentSendStatus: LnInvoicePaymentSendStatusQuery,
    },
  },
} as const

export const QueryType = GT.Object({
  name: "Query",
  fields: {
    ...queryFields.unauthed,
    ...queryFields.authed.atAccountLevel,
    ...queryFields.authed.atWalletLevel,
  },
})
