import {
  getBankAccountManageAttemptLimits,
  getConsentLogAttemptLimits,
  getFailedLoginAttemptPerIpLimits,
  getFailedLoginAttemptPerLoginIdentifierLimits,
  getFygaroCheckoutCreateAttemptLimits,
  getFygaroTopupAllowanceAttemptLimits,
  getInviteCreateAttemptLimits,
  getInviteTargetAttemptLimits,
  getInvoiceCreateAttemptLimits,
  getInvoiceCreateForRecipientAttemptLimits,
  getOnChainAddressCreateAttemptLimits,
  getPaymentSendAttemptLimits,
  getPaymentSendDailyAttemptLimits,
  getPosOnChainAddressCreateAttemptLimits,
  getPosOnChainAddressCreatePerIpAttemptLimits,
  getPosOnChainCreatePerIpLimits,
  getPosOnChainStatusPerIpLimits,
  getPosOnChainSupportedPerIpLimits,
  getRequestCodeBlockedCountryPerIpLimits,
  getRequestCodePerIpLimits,
  getRequestCodePerLoginIdentifierLimits,
} from "@config"

import { toSeconds } from "@domain/primitives"

import {
  RateLimiterExceededError,
  UsernameSearchRateLimiterExceededError,
  BankAccountManageRateLimiterExceededError,
  ConsentLogIpRateLimiterExceededError,
  FygaroCheckoutCreateRateLimiterExceededError,
  FygaroTopupAllowanceRateLimiterExceededError,
  InviteCreateRateLimiterExceededError,
  InviteTargetRateLimiterExceededError,
  InvoiceCreateForRecipientRateLimiterExceededError,
  InvoiceCreateRateLimiterExceededError,
  OnChainAddressCreateRateLimiterExceededError,
  PaymentSendRateLimiterExceededError,
  PosOnChainAddressCreatePerIpRateLimiterExceededError,
  PosOnChainAddressCreateRateLimiterExceededError,
  PosOnChainCheckoutIpRateLimiterExceededError,
  UserLoginIpRateLimiterExceededError,
  UserLoginIdentifierRateLimiterExceededError,
  UserCodeAttemptIpRateLimiterExceededError,
  UserCodeAttemptIdentifierRateLimiterExceededError,
  UserCodeAttemptBlockedCountryIpRateLimiterExceededError,
} from "./errors"

export const RateLimitPrefix = {
  requestCodeAttemptPerLoginIdentifier: "request_code_attempt_id",
  requestCodeAttemptPerIp: "request_code_attempt_ip",
  requestCodeBlockedCountryPerIp: "request_code_blocked_country_ip",
  failedLoginAttemptPerLoginIdentifier: "login_attempt_id",
  failedLoginAttemptPerIp: "login_attempt_ip",
  invoiceCreate: "invoice_create",
  invoiceCreateForRecipient: "invoice_create_for_recipient",
  onChainAddressCreate: "onchain_address_create",
  inviteCreate: "invite_daily",
  inviteTarget: "invite_target",
  fygaroCheckoutCreate: "fygaro_checkout_create",
  consentLog: "consent_log_ip",
  fygaroTopupAllowance: "fygaro_topup_allowance",
  bankAccountManage: "bank_account_manage",
  paymentSend: "payment_send",
  paymentSendDaily: "payment_send_daily",
  abuseStrike: "abuse_strike",
  usernameSearch: "username_search",
  posOnChainAddressCreate: "pos_onchain_address_create",
  posOnChainAddressCreatePerIp: "pos_onchain_address_create_ip",
  posOnChainSupportedPerIp: "pos_onchain_supported_ip",
  posOnChainCreatePerIp: "pos_onchain_create_ip",
  posOnChainStatusPerIp: "pos_onchain_status_ip",
  posUsdtAddressCreate: "pos_usdt_address_create",
  posUsdtAddressCreatePerIp: "pos_usdt_address_create_ip",
  posUsdtSupportedPerIp: "pos_usdt_supported_ip",
  posUsdtCreatePerIp: "pos_usdt_create_ip",
  posUsdtStatusPerIp: "pos_usdt_status_ip",
  posUsdtLiveConsentPerIp: "pos_usdt_live_consent_ip",
  posUsdtLiveConsentPerReceipt: "pos_usdt_live_consent_receipt",
  usdtSendQuotePerAccount: "usdt_send_quote_account",
  usdtSendSubmitPerAccount: "usdt_send_submit_account",
} as const

export const RateLimitConfig: { [key: string]: RateLimitConfig } = {
  // Outbound USDT (app/usdt-send). Quotes are cheap reads; submits move money.
  usdtSendQuotePerAccount: {
    key: RateLimitPrefix.usdtSendQuotePerAccount,
    limits: { points: 30, duration: toSeconds(60), blockDuration: toSeconds(60) },
    error: RateLimiterExceededError,
  },
  usdtSendSubmitPerAccount: {
    key: RateLimitPrefix.usdtSendSubmitPerAccount,
    limits: {
      points: 10,
      duration: toSeconds(60 * 60),
      blockDuration: toSeconds(60 * 10),
    },
    error: RateLimiterExceededError,
  },
  usernameSearch: {
    key: RateLimitPrefix.usernameSearch,
    limits: { points: 30, duration: toSeconds(60), blockDuration: toSeconds(60) },
    error: UsernameSearchRateLimiterExceededError,
  },
  requestCodeAttemptPerLoginIdentifier: {
    key: RateLimitPrefix.requestCodeAttemptPerLoginIdentifier,
    limits: getRequestCodePerLoginIdentifierLimits(),
    error: UserCodeAttemptIdentifierRateLimiterExceededError,
  },
  requestCodeAttemptPerIp: {
    key: RateLimitPrefix.requestCodeAttemptPerIp,
    limits: getRequestCodePerIpLimits(),
    error: UserCodeAttemptIpRateLimiterExceededError,
  },
  // Requests for a destination country we refuse to pay for. The existing-user
  // carve-out answers "does this number hold a Flash account" for free — no
  // provider spend, so none of the economics that bound every other
  // enumeration attempt apply. This bucket is what bounds it.
  requestCodeBlockedCountryPerIp: {
    key: RateLimitPrefix.requestCodeBlockedCountryPerIp,
    limits: getRequestCodeBlockedCountryPerIpLimits(),
    error: UserCodeAttemptBlockedCountryIpRateLimiterExceededError,
  },
  failedLoginAttemptPerLoginIdentifier: {
    key: RateLimitPrefix.failedLoginAttemptPerLoginIdentifier,
    limits: getFailedLoginAttemptPerLoginIdentifierLimits(),
    error: UserLoginIdentifierRateLimiterExceededError,
  },
  failedLoginAttemptPerIp: {
    key: RateLimitPrefix.failedLoginAttemptPerIp,
    limits: getFailedLoginAttemptPerIpLimits(),
    error: UserLoginIpRateLimiterExceededError,
  },
  invoiceCreate: {
    key: RateLimitPrefix.invoiceCreate,
    limits: getInvoiceCreateAttemptLimits(),
    error: InvoiceCreateRateLimiterExceededError,
  },
  invoiceCreateForRecipient: {
    key: RateLimitPrefix.invoiceCreateForRecipient,
    limits: getInvoiceCreateForRecipientAttemptLimits(),
    error: InvoiceCreateForRecipientRateLimiterExceededError,
  },
  onChainAddressCreate: {
    key: RateLimitPrefix.onChainAddressCreate,
    limits: getOnChainAddressCreateAttemptLimits(),
    error: OnChainAddressCreateRateLimiterExceededError,
  },
  // Public POS on-chain checkout: address allocation per merchant account,
  // and per caller IP per merchant (keyed `${ip}:${accountId}`), consumed in
  // that order by src/services/pos-on-chain/flash.ts.
  posOnChainAddressCreate: {
    key: RateLimitPrefix.posOnChainAddressCreate,
    limits: getPosOnChainAddressCreateAttemptLimits(),
    error: PosOnChainAddressCreateRateLimiterExceededError,
  },
  posOnChainAddressCreatePerIp: {
    key: RateLimitPrefix.posOnChainAddressCreatePerIp,
    limits: getPosOnChainAddressCreatePerIpAttemptLimits(),
    error: PosOnChainAddressCreatePerIpRateLimiterExceededError,
  },
  // Per-IP request budgets for the three public checkout operations.
  posOnChainSupportedPerIp: {
    key: RateLimitPrefix.posOnChainSupportedPerIp,
    limits: getPosOnChainSupportedPerIpLimits(),
    error: PosOnChainCheckoutIpRateLimiterExceededError,
  },
  posOnChainCreatePerIp: {
    key: RateLimitPrefix.posOnChainCreatePerIp,
    limits: getPosOnChainCreatePerIpLimits(),
    error: PosOnChainCheckoutIpRateLimiterExceededError,
  },
  posOnChainStatusPerIp: {
    key: RateLimitPrefix.posOnChainStatusPerIp,
    limits: getPosOnChainStatusPerIpLimits(),
    error: PosOnChainCheckoutIpRateLimiterExceededError,
  },
  // Public POS USDT checkout (src/services/pos-usdt-checkout): its own buckets
  // so it cannot spend the bitcoin checkout's, under the same configured limits.
  posUsdtAddressCreate: {
    key: RateLimitPrefix.posUsdtAddressCreate,
    limits: getPosOnChainAddressCreateAttemptLimits(),
    error: PosOnChainAddressCreateRateLimiterExceededError,
  },
  posUsdtAddressCreatePerIp: {
    key: RateLimitPrefix.posUsdtAddressCreatePerIp,
    limits: getPosOnChainAddressCreatePerIpAttemptLimits(),
    error: PosOnChainAddressCreatePerIpRateLimiterExceededError,
  },
  posUsdtSupportedPerIp: {
    key: RateLimitPrefix.posUsdtSupportedPerIp,
    limits: getPosOnChainSupportedPerIpLimits(),
    error: PosOnChainCheckoutIpRateLimiterExceededError,
  },
  posUsdtCreatePerIp: {
    key: RateLimitPrefix.posUsdtCreatePerIp,
    limits: getPosOnChainCreatePerIpLimits(),
    error: PosOnChainCheckoutIpRateLimiterExceededError,
  },
  posUsdtStatusPerIp: {
    key: RateLimitPrefix.posUsdtStatusPerIp,
    limits: getPosOnChainStatusPerIpLimits(),
    error: PosOnChainCheckoutIpRateLimiterExceededError,
  },
  // POS USDT Live Activity opt-in (src/app/pos-usdt-checkout/live-updates.ts).
  // Per caller IP first, then per receipt (keyed by the checkout key, never
  // the receipt id). A device enrolls once and rotates its token rarely.
  posUsdtLiveConsentPerIp: {
    key: RateLimitPrefix.posUsdtLiveConsentPerIp,
    limits: { points: 30, duration: toSeconds(60), blockDuration: toSeconds(60) },
    error: PosOnChainCheckoutIpRateLimiterExceededError,
  },
  posUsdtLiveConsentPerReceipt: {
    key: RateLimitPrefix.posUsdtLiveConsentPerReceipt,
    limits: { points: 12, duration: toSeconds(600), blockDuration: toSeconds(600) },
    error: PosOnChainCheckoutIpRateLimiterExceededError,
  },
  inviteCreate: {
    key: RateLimitPrefix.inviteCreate,
    limits: getInviteCreateAttemptLimits(),
    error: InviteCreateRateLimiterExceededError,
  },
  inviteTarget: {
    key: RateLimitPrefix.inviteTarget,
    limits: getInviteTargetAttemptLimits(),
    error: InviteTargetRateLimiterExceededError,
  },
  // Same class of per-account resource-minting call as invoiceCreate and
  // onChainAddressCreate — except this one also runs an ERPNext list query per
  // call, against the exact read every other card top-up depends on.
  fygaroCheckoutCreate: {
    key: RateLimitPrefix.fygaroCheckoutCreate,
    limits: getFygaroCheckoutCreateAttemptLimits(),
    error: FygaroCheckoutCreateRateLimiterExceededError,
  },
  // The read side of the same ERPNext dependency, and the CHEAPER one to abuse:
  // no amount argument, so nothing can short-circuit before the trailing-24h
  // list query runs. Its own key so a customer who has spent the mutation's
  // budget can still be told what is left of their allowance.
  fygaroTopupAllowance: {
    key: RateLimitPrefix.fygaroTopupAllowance,
    limits: getFygaroTopupAllowanceAttemptLimits(),
    error: FygaroTopupAllowanceRateLimiterExceededError,
  },
  // Self-serve ERPNext bank account writes: instant (no review) and several
  // ERPNext round trips each. One shared per-account budget across all four.
  bankAccountManage: {
    key: RateLimitPrefix.bankAccountManage,
    limits: getBankAccountManageAttemptLimits(),
    error: BankAccountManageRateLimiterExceededError,
  },
  // ENG-573 send guard: two buckets on the same per-account key — a burst
  // bucket and a daily bucket. Both count *attempts*, rejected ones included,
  // so probing the amount space is bounded by the caller's own budget.
  paymentSend: {
    key: RateLimitPrefix.paymentSend,
    limits: getPaymentSendAttemptLimits(),
    error: PaymentSendRateLimiterExceededError,
  },
  paymentSendDaily: {
    key: RateLimitPrefix.paymentSendDaily,
    limits: getPaymentSendDailyAttemptLimits(),
    error: PaymentSendRateLimiterExceededError,
  },
  // Public, unauthenticated write endpoint (consent evidence from the
  // getflash.io/invite page). Per-IP: one legitimate submission per accept
  // click, so the ceiling is far above any real use and far below abuse.
  consentLog: {
    key: RateLimitPrefix.consentLog,
    limits: getConsentLogAttemptLimits(),
    error: ConsentLogIpRateLimiterExceededError,
  },
}
