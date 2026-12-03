import { GT } from "@graphql/index"
import CashWalletCutoverQuery from "@graphql/shared/root/query/cash-wallet-cutover"

import { usdtSupportChecking } from "./usdt-support"

import AllLevelsQuery from "./root/query/all-levels"
import LightningInvoiceQuery from "./root/query/lightning-invoice"
import LightningPaymentQuery from "./root/query/lightning-payment"
import TransactionByIdQuery from "./root/query/transaction-by-id"
import TransactionDetailsByIdQuery from "./root/query/transaction-details-by-id"
import TransactionsByHashQuery from "./root/query/transactions-by-hash"
import AccountDetailsByUserPhoneQuery from "./root/query/account-details-by-phone"
import AccountDetailsByUsernameQuery from "./root/query/account-details-by-username"
import AccountDetailsByUserEmailQuery from "./root/query/account-details-by-email"
import ListWalletIdsQuery from "./root/query/all-walletids"
import WalletQuery from "./root/query/wallet"
import AccountDetailsByAccountId from "./root/query/account-details-by-account-id"
import AccountDetailsByNpubQuery from "./root/query/account-details-by-npub"
import MerchantsPendingApprovalQuery from "./root/query/merchants-pending-approval-listing"
import IdDocumentReadUrlQuery from "./root/query/id-document-read-url"
import NotificationTopicsQuery from "./root/query/notification-topics"
import BridgeReconciliationOrphansQuery from "./root/query/bridge-reconciliation-orphans"
import CashWalletMigrationsQuery from "./root/query/cash-wallet-migrations"
import InvitesListQuery from "./root/query/invites-list"
import InviteByIdQuery from "./root/query/invite-by-id"

export const queryFields = {
  unauthed: {},
  authed: {
    usdtSupportChecking,
    allLevels: AllLevelsQuery,
    accountDetailsByUserPhone: AccountDetailsByUserPhoneQuery,
    accountDetailsByUsername: AccountDetailsByUsernameQuery,
    accountDetailsByEmail: AccountDetailsByUserEmailQuery,
    accountDetailsByAccountId: AccountDetailsByAccountId,
    accountDetailsByNpub: AccountDetailsByNpubQuery,
    transactionById: TransactionByIdQuery,
    transactionDetailsById: TransactionDetailsByIdQuery,
    transactionsByHash: TransactionsByHashQuery,
    lightningInvoice: LightningInvoiceQuery,
    lightningPayment: LightningPaymentQuery,
    listWalletIds: ListWalletIdsQuery,
    wallet: WalletQuery,
    merchantsPendingApproval: MerchantsPendingApprovalQuery,
    idDocumentReadUrl: IdDocumentReadUrlQuery,
    notificationTopics: NotificationTopicsQuery,
    bridgeReconciliationOrphans: BridgeReconciliationOrphansQuery,
    cashWalletCutover: CashWalletCutoverQuery,
    cashWalletMigrations: CashWalletMigrationsQuery,
    invitesList: InvitesListQuery,
    inviteById: InviteByIdQuery,
  },
}

export const QueryType = GT.Object({
  name: "Query",
  fields: () => ({ ...queryFields.unauthed, ...queryFields.authed }),
})
