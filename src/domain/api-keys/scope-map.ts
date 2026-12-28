// FIP-07: deny-by-default scope enforcement for API-key-authenticated requests.
//
// Every authed root field in the public schema must appear here, mapped to the
// ApiKeyScope it requires or to "BLOCKED" (session-only — never callable with an
// API key). A field missing from this map is treated as BLOCKED by the shield
// rule, and the completeness unit test fails so the omission is caught in CI.

export const API_KEY_FIELD_BLOCKED = "BLOCKED" as const

export type ApiKeyFieldAccess = ApiKeyScope | typeof API_KEY_FIELD_BLOCKED

export const apiKeyScopeForField: Readonly<Record<string, ApiKeyFieldAccess>> =
  Object.freeze({
    // ── Queries ────────────────────────────────────────────────────────────
    me: "read:user",
    transactionDetails: "read:transactions",
    latestAccountUpgradeRequest: "BLOCKED",
    bridgeKycStatus: "BLOCKED",
    bridgeKycRejectionReasons: "BLOCKED",
    // Both read card-top-up state for the calling account. BLOCKED alongside
    // the other fiat-rail reads (cashout, Bridge): an API key has no business
    // seeing, or polling, a customer's payment outcomes.
    fygaroTopupAllowance: "BLOCKED",
    fygaroTopupStatus: "BLOCKED",
    cashoutRate: "BLOCKED",
    myReferrals: "BLOCKED",
    searchUsernames: "BLOCKED",
    bridgeVirtualAccount: "BLOCKED",
    bridgeExternalAccounts: "BLOCKED",
    bridgeWithdrawalRequest: "BLOCKED",
    bridgeWithdrawals: "BLOCKED",
    // The card (ENG-927): identity, the card number page and the card's money.
    // Session only, like the Bridge rail.
    virtualCard: "BLOCKED",
    virtualCardPurchases: "BLOCKED",
    apiKeys: "BLOCKED",
    onChainTxFee: "read:wallet",
    onChainUsdTxFee: "read:wallet",
    onChainUsdTxFeeAsBtcDenominated: "read:wallet",
    // The outcome of a send the key's own wallet made: the same reach as the
    // wallet's transaction list.
    lnInvoicePaymentSendStatus: "read:wallet",

    // ── Mutations: session-only (auth/identity/KYC/cashout/key management) ─
    userLoginUpgrade: "BLOCKED",
    userEmailRegistrationInitiate: "BLOCKED",
    userEmailRegistrationValidate: "BLOCKED",
    userEmailDelete: "BLOCKED",
    userPhoneRegistrationInitiate: "BLOCKED",
    userPhoneRegistrationValidate: "BLOCKED",
    userPhoneDelete: "BLOCKED",
    userTotpRegistrationInitiate: "BLOCKED",
    userTotpRegistrationValidate: "BLOCKED",
    userTotpDelete: "BLOCKED",
    userQuizQuestionUpdateCompleted: "BLOCKED",
    quizCompleted: "BLOCKED",
    deviceNotificationTokenCreate: "BLOCKED",
    businessAccountUpgradeRequest: "BLOCKED",
    accountCapabilityUpgradeRequest: "BLOCKED",
    redeemInvite: "BLOCKED",
    bankAccountUpdateRequest: "BLOCKED",
    bankAccountAdd: "BLOCKED",
    bankAccountUpdate: "BLOCKED",
    bankAccountSetDefault: "BLOCKED",
    bankAccountDelete: "BLOCKED",
    accountDelete: "BLOCKED",
    feedbackSubmit: "BLOCKED",
    idDocumentUploadUrlGenerate: "BLOCKED",
    updateExternalWallet: "BLOCKED",
    bridgeInitiateKyc: "BLOCKED",
    bridgeCreateVirtualAccount: "BLOCKED",
    bridgeAddExternalAccount: "BLOCKED",
    bridgeExchangePlaidPublicToken: "BLOCKED",
    bridgeCreateExternalAccount: "BLOCKED",
    bridgeSetDefaultExternalAccount: "BLOCKED",
    bridgeDeleteExternalAccount: "BLOCKED",
    bridgeRequestWithdrawal: "BLOCKED",
    bridgeInitiateWithdrawal: "BLOCKED",
    bridgeCancelWithdrawalRequest: "BLOCKED",
    virtualCardStart: "BLOCKED",
    virtualCardIdentityLink: "BLOCKED",
    virtualCardIssue: "BLOCKED",
    virtualCardReveal: "BLOCKED",
    virtualCardFreeze: "BLOCKED",
    virtualCardLoad: "BLOCKED",
    virtualCardTestAddMoney: "BLOCKED",
    virtualCardTestPurchase: "BLOCKED",
    // Mints a payment link that charges a card. Interactive-session only, in
    // the same family as the cashout and Bridge money-movement mutations.
    fygaroCheckoutCreate: "BLOCKED",
    requestCashout: "BLOCKED",
    initiateCashout: "BLOCKED",
    apiKeyCreate: "BLOCKED",
    apiKeyRevoke: "BLOCKED",
    apiKeyRotate: "BLOCKED",

    // ── Mutations: write:user ──────────────────────────────────────────────
    userUpdateLanguage: "write:user",
    userUpdateUsername: "write:user",
    userUpdateNpub: "write:user",
    userContactUpdateAlias: "write:user",
    accountUpdateDefaultWalletId: "write:user",
    accountUpdateDisplayCurrency: "write:user",
    accountEnableNotificationCategory: "write:user",
    accountDisableNotificationCategory: "write:user",
    accountEnableNotificationChannel: "write:user",
    accountDisableNotificationChannel: "write:user",

    // ── Invites ────────────────────────────────────────────────────────────
    // The scope alone sends nothing: the account must also be an approved
    // partner (apiInvites in the yaml).
    createInvite: "write:invites",
    invite: "write:invites",

    // ── Mutations: admin ───────────────────────────────────────────────────
    callbackEndpointAdd: "admin",
    callbackEndpointDelete: "admin",

    // ── Mutations: read:wallet (read-only fee probes) ──────────────────────
    lnInvoiceFeeProbe: "read:wallet",
    lnUsdInvoiceFeeProbe: "read:wallet",
    lnNoAmountInvoiceFeeProbe: "read:wallet",
    lnNoAmountUsdInvoiceFeeProbe: "read:wallet",

    // ── Mutations: write:wallet ────────────────────────────────────────────
    intraLedgerPaymentSend: "write:wallet",
    intraLedgerUsdPaymentSend: "write:wallet",
    lnInvoiceCreate: "write:wallet",
    lnUsdInvoiceCreate: "write:wallet",
    lnNoAmountInvoiceCreate: "write:wallet",
    lnInvoicePaymentSend: "write:wallet",
    lnNoAmountInvoicePaymentSend: "write:wallet",
    lnNoAmountUsdInvoicePaymentSend: "write:wallet",
    lnurlPaymentSend: "write:wallet",
    onChainAddressCreate: "write:wallet",
    onChainAddressCurrent: "write:wallet",
    onChainPaymentSend: "write:wallet",
    onChainUsdPaymentSend: "write:wallet",
    onChainUsdPaymentSendAsBtcDenominated: "write:wallet",
    onChainPaymentSendAll: "write:wallet",
    walletSplitsSet: "write:wallet",
    walletSplitDelete: "write:wallet",
  })

// Nested-field guards: a root field like `me` only requires read:user, but the
// wallet/transaction data reachable through its object graph must each require
// its own scope so a read:user key can't escalate to balances or transaction
// history. Keyed by GraphQL type name → field → required scope. The completeness
// test asserts every sensitive field on these types is listed here.
export const apiKeyNestedFieldScopes: Record<
  string,
  Record<string, ApiKeyScope>
> = Object.freeze({
  ConsumerAccount: {
    wallets: "read:wallet",
    transactions: "read:transactions",
    csvTransactions: "read:transactions",
  },
  UserContact: {
    transactions: "read:transactions",
    transactionsCount: "read:transactions",
  },
  BTCWallet: {
    balance: "read:wallet",
    pendingIncomingBalance: "read:wallet",
    transactions: "read:transactions",
    transactionsByAddress: "read:transactions",
    splits: "read:wallet",
  },
  UsdWallet: {
    balance: "read:wallet",
    pendingIncomingBalance: "read:wallet",
    transactions: "read:transactions",
    transactionsByAddress: "read:transactions",
    splits: "read:wallet",
  },
  UsdtWallet: {
    balance: "read:wallet",
    pendingIncomingBalance: "read:wallet",
    transactions: "read:transactions",
    transactionsByAddress: "read:transactions",
    splits: "read:wallet",
  },
})

// Scopes a key only has when it was created with them by name. Keys with "admin"
// existed before these did, and their owners never agreed to them.
const SCOPES_NOT_IN_ADMIN: ReadonlySet<ApiKeyScope> = new Set(["write:invites"])

// admin grants every non-BLOCKED scope except SCOPES_NOT_IN_ADMIN; write:X
// implies read:X.
// BLOCKED fields never reach this check — they are rejected outright.
export const hasApiKeyScope = ({
  grantedScopes,
  required,
}: {
  grantedScopes: string[]
  required: ApiKeyScope
}): boolean => {
  if (grantedScopes.includes(required)) return true
  if (SCOPES_NOT_IN_ADMIN.has(required)) return false
  if (grantedScopes.includes("admin")) return true
  if (required.startsWith("read:")) {
    const writeEquivalent = `write:${required.slice("read:".length)}`
    if (grantedScopes.includes(writeEquivalent)) return true
  }
  return false
}
