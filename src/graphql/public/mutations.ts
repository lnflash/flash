import { GT } from "@graphql/index"

import DeviceNotificationTokenCreateMutation from "@graphql/public/root/mutation/device-notification-token-create"
import IntraLedgerPaymentSendMutation from "@graphql/public/root/mutation/intraledger-payment-send"
import IntraLedgerUsdPaymentSendMutation from "@graphql/public/root/mutation/intraledger-usd-payment-send"
import LnInvoiceCreateMutation from "@graphql/public/root/mutation/ln-invoice-create"
import LnUsdInvoiceCreateMutation from "@graphql/public/root/mutation/ln-usd-invoice-create"
import LnInvoiceCreateOnBehalfOfRecipientMutation from "@graphql/public/root/mutation/ln-invoice-create-on-behalf-of-recipient"
import LnUsdInvoiceCreateOnBehalfOfRecipientMutation from "@graphql/public/root/mutation/ln-usd-invoice-create-on-behalf-of-recipient"
import LnInvoiceFeeProbeMutation from "@graphql/public/root/mutation/ln-invoice-fee-probe"
import LnUsdInvoiceFeeProbeMutation from "@graphql/public/root/mutation/ln-usd-invoice-fee-probe"
import LnInvoicePaymentSendMutation from "@graphql/public/root/mutation/ln-invoice-payment-send"
import LnNoAmountInvoiceCreateMutation from "@graphql/public/root/mutation/ln-noamount-invoice-create"
import LnNoAmountInvoiceCreateOnBehalfOfRecipientMutation from "@graphql/public/root/mutation/ln-noamount-invoice-create-on-behalf-of-recipient"
import LnNoAmountInvoiceFeeProbeMutation from "@graphql/public/root/mutation/ln-noamount-invoice-fee-probe"
import LnNoAmountUsdInvoiceFeeProbeMutation from "@graphql/public/root/mutation/ln-noamount-usd-invoice-fee-probe"
import LnNoAmountInvoicePaymentSendMutation from "@graphql/public/root/mutation/ln-noamount-invoice-payment-send"
import LnNoAmountUsdInvoicePaymentSendMutation from "@graphql/public/root/mutation/ln-noamount-usd-invoice-payment-send"
import LnurlPaymentSendMutation from "@graphql/public/root/mutation/lnurl-payment-send"
import OnChainAddressCreateMutation from "@graphql/public/root/mutation/on-chain-address-create"
import OnChainAddressCurrentMutation from "@graphql/public/root/mutation/on-chain-address-current"
import UserLoginMutation from "@graphql/shared/root/mutation/user-login"

import UserLogoutMutation from "@graphql/public/root/mutation/user-logout"
import UserUpdateLanguageMutation from "@graphql/public/root/mutation/user-update-language"
import UserUpdateUsernameMutation from "@graphql/public/root/mutation/user-update-username"
import AccountUpdateDefaultWalletIdMutation from "@graphql/public/root/mutation/account-update-default-wallet-id"
import AccountUpdateDisplayCurrencyMutation from "@graphql/public/root/mutation/account-update-display-currency"
import BusinessAccountUpgradeRequestMutation from "@graphql/public/root/mutation/business-account-upgrade-request"
import AccountCapabilityUpgradeRequestMutation from "@graphql/public/root/mutation/account-capability-upgrade-request"
import UserContactUpdateAliasMutation from "@graphql/public/root/mutation/user-contact-update-alias"
import UserQuizQuestionUpdateCompletedMutation from "@graphql/public/root/mutation/user-quiz-question-update-completed"
import OnChainPaymentSendMutation from "@graphql/public/root/mutation/onchain-payment-send"
import OnChainUsdPaymentSendMutation from "@graphql/public/root/mutation/onchain-usd-payment-send"
import OnChainUsdPaymentSendAsBtcDenominatedMutation from "@graphql/public/root/mutation/onchain-usd-payment-send-as-sats"
import OnChainPaymentSendAllMutation from "@graphql/public/root/mutation/onchain-payment-send-all"
import CaptchaRequestAuthCodeMutation from "@graphql/shared/root/mutation/captcha-request-auth-code"
import CaptchaCreateChallengeMutation from "@graphql/shared/root/mutation/captcha-create-challenge"
import QuizCompletedMutation from "@graphql/public/root/mutation/quiz-completed"
import AccountDeleteMutation from "@graphql/public/root/mutation/account-delete"
import WalletSplitsSetMutation from "@graphql/public/root/mutation/wallet-splits-set"
import WalletSplitDeleteMutation from "@graphql/public/root/mutation/wallet-split-delete"
import UserLoginUpgradeMutation from "@graphql/public/root/mutation/user-login-upgrade"
import UserEmailRegistrationInitiateMutation from "@graphql/public/root/mutation/user-email-registration-initiate"
import UserEmailRegistrationValidateMutation from "@graphql/public/root/mutation/user-email-registration-validate"
import FeedbackSubmitMutation from "@graphql/public/root/mutation/feedback-submit"
import UserEmailDeleteMutation from "@graphql/public/root/mutation/user-email-delete"
import UserPhoneDeleteMutation from "@graphql/public/root/mutation/user-phone-delete"
import UserTotpRegistrationInitiateMutation from "@graphql/public/root/mutation/user-totp-registration-initiate"
import UserTotpRegistrationValidateMutation from "@graphql/public/root/mutation/user-totp-registration-validate"
import UserPhoneRegistrationInitiateMutation from "@graphql/public/root/mutation/user-phone-registration-initiate"
import UserPhoneRegistrationValidateMutation from "@graphql/public/root/mutation/user-phone-registration-validate"
import UserTotpDeleteMutation from "@graphql/public/root/mutation/user-totp-delete"

import MerchantMapSuggestMutation from "@graphql/public/root/mutation/merchant-map-suggest"
import CreateInviteMutation from "@graphql/public/root/mutation/create-invite"
import RedeemInviteMutation from "@graphql/public/root/mutation/redeem-invite"

import CallbackEndpointAdd from "./root/mutation/callback-endpoint-add"
import CallbackEndpointDelete from "./root/mutation/callback-endpoint-delete"
import AccountEnableNotificationCategoryMutation from "./root/mutation/account-enable-notification-category-for-channel"
import AccountDisableNotificationCategoryMutation from "./root/mutation/account-disable-notification-category-for-channel"
import AccountEnableNotificationChannelMutation from "./root/mutation/account-enable-notification-channel"
import AccountDisableNotificationChannelMutation from "./root/mutation/account-disable-notification-channel"
import UserUpdateNpubMutation from "./root/mutation/user-update-npub"
import RequestCashoutMutation from "./root/mutation/offers/request-cash-out"
import InitiateCashoutMutation from "./root/mutation/offers/initiate-cash-out"
import IdDocumentUploadUrlGenerateMutation from "./root/mutation/id-document-upload-url-generate"
import UpdateExternalWalletMutation from "./root/mutation/update-external-wallet"
import BridgeInitiateKycMutation from "./root/mutation/bridge-initiate-kyc"
import FygaroCheckoutCreateMutation from "./root/mutation/fygaro-checkout-create"
import BridgeCreateVirtualAccountMutation from "./root/mutation/bridge-create-virtual-account"
import BridgeAddExternalAccountMutation from "./root/mutation/bridge-add-external-account"
import BridgeExchangePlaidPublicTokenMutation from "./root/mutation/bridge-exchange-plaid-public-token"
import BridgeCreateExternalAccountMutation from "./root/mutation/bridge-create-external-account"
import BridgeSetDefaultExternalAccountMutation from "./root/mutation/bridge-set-default-external-account"
import BridgeDeleteExternalAccountMutation from "./root/mutation/bridge-delete-external-account"
import BridgeRequestWithdrawalMutation from "./root/mutation/bridge-request-withdrawal"
import BridgeInitiateWithdrawalMutation from "./root/mutation/bridge-initiate-withdrawal"
import BridgeCancelWithdrawalRequestMutation from "./root/mutation/bridge-cancel-withdrawal-request"
import ApiKeyCreateMutation from "./root/mutation/api-key-create"
import ApiKeyRevokeMutation from "./root/mutation/api-key-revoke"
import ApiKeyRotateMutation from "./root/mutation/api-key-rotate"
import BankAccountUpdateRequestMutation from "./root/mutation/bank-account-update-request"
import BankAccountAddMutation from "./root/mutation/bank-account-add"
import BankAccountUpdateMutation from "./root/mutation/bank-account-update"
import BankAccountSetDefaultMutation from "./root/mutation/bank-account-set-default"
import BankAccountDeleteMutation from "./root/mutation/bank-account-delete"
import VirtualCardStartMutation from "./root/mutation/virtual-card-start"
import VirtualCardIdentityLinkMutation from "./root/mutation/virtual-card-identity-link"
import VirtualCardIssueMutation from "./root/mutation/virtual-card-issue"
import VirtualCardRevealMutation from "./root/mutation/virtual-card-reveal"
import VirtualCardFreezeMutation from "./root/mutation/virtual-card-freeze"
import VirtualCardLoadMutation from "./root/mutation/virtual-card-load"
import VirtualCardTestAddMoneyMutation from "./root/mutation/virtual-card-test-add-money"
import VirtualCardTestPurchaseMutation from "./root/mutation/virtual-card-test-purchase"

import { posOnChain } from "./pos-on-chain"
import { posUsdt } from "./pos-usdt"
import { posUsdtLive } from "./pos-usdt/live"

// TODO: // const fields: { [key: string]: GraphQLFieldConfig<any, GraphQLPublicContext> }
export const mutationFields = {
  unauthed: {
    posOnChainCheckoutCreate: posOnChain.create,
    posUsdtCheckoutCreate: posUsdt.create,
    posUsdtLiveUpdateConsent: posUsdtLive.consent,
    captchaCreateChallenge: CaptchaCreateChallengeMutation,
    captchaRequestAuthCode: CaptchaRequestAuthCodeMutation,
    userLogin: UserLoginMutation,
    userLogout: UserLogoutMutation,

    lnInvoiceCreateOnBehalfOfRecipient: LnInvoiceCreateOnBehalfOfRecipientMutation,
    lnUsdInvoiceCreateOnBehalfOfRecipient: LnUsdInvoiceCreateOnBehalfOfRecipientMutation,
    lnNoAmountInvoiceCreateOnBehalfOfRecipient:
      LnNoAmountInvoiceCreateOnBehalfOfRecipientMutation,

    merchantMapSuggest: MerchantMapSuggestMutation,
  },

  authed: {
    atAccountLevel: {
      userLoginUpgrade: UserLoginUpgradeMutation,
      userEmailRegistrationInitiate: UserEmailRegistrationInitiateMutation,
      userEmailRegistrationValidate: UserEmailRegistrationValidateMutation,
      userEmailDelete: UserEmailDeleteMutation,
      userPhoneRegistrationInitiate: UserPhoneRegistrationInitiateMutation,
      userPhoneRegistrationValidate: UserPhoneRegistrationValidateMutation,
      userPhoneDelete: UserPhoneDeleteMutation,
      userTotpRegistrationInitiate: UserTotpRegistrationInitiateMutation,
      userTotpRegistrationValidate: UserTotpRegistrationValidateMutation,
      userTotpDelete: UserTotpDeleteMutation,

      userQuizQuestionUpdateCompleted: UserQuizQuestionUpdateCompletedMutation,
      quizCompleted: QuizCompletedMutation,
      deviceNotificationTokenCreate: DeviceNotificationTokenCreateMutation,

      userUpdateLanguage: UserUpdateLanguageMutation,
      userUpdateUsername: UserUpdateUsernameMutation,
      userUpdateNpub: UserUpdateNpubMutation,
      userContactUpdateAlias: UserContactUpdateAliasMutation,
      accountUpdateDefaultWalletId: AccountUpdateDefaultWalletIdMutation,
      accountUpdateDisplayCurrency: AccountUpdateDisplayCurrencyMutation,
      businessAccountUpgradeRequest: BusinessAccountUpgradeRequestMutation,
      accountCapabilityUpgradeRequest: AccountCapabilityUpgradeRequestMutation,
      bankAccountUpdateRequest: BankAccountUpdateRequestMutation,
      bankAccountAdd: BankAccountAddMutation,
      bankAccountUpdate: BankAccountUpdateMutation,
      bankAccountSetDefault: BankAccountSetDefaultMutation,
      bankAccountDelete: BankAccountDeleteMutation,
      accountEnableNotificationCategory: AccountEnableNotificationCategoryMutation,
      accountDisableNotificationCategory: AccountDisableNotificationCategoryMutation,
      accountEnableNotificationChannel: AccountEnableNotificationChannelMutation,
      accountDisableNotificationChannel: AccountDisableNotificationChannelMutation,
      accountDelete: AccountDeleteMutation,
      feedbackSubmit: FeedbackSubmitMutation,

      createInvite: CreateInviteMutation,
      // Requires an authenticated session (mobile redeems post-login); keeping
      // it authed also puts it behind API-key scope enforcement (BLOCKED).
      redeemInvite: RedeemInviteMutation,

      callbackEndpointAdd: CallbackEndpointAdd,
      callbackEndpointDelete: CallbackEndpointDelete,

      idDocumentUploadUrlGenerate: IdDocumentUploadUrlGenerateMutation,

      updateExternalWallet: UpdateExternalWalletMutation,
      bridgeInitiateKyc: BridgeInitiateKycMutation,
      fygaroCheckoutCreate: FygaroCheckoutCreateMutation,
      bridgeCreateVirtualAccount: BridgeCreateVirtualAccountMutation,
      bridgeAddExternalAccount: BridgeAddExternalAccountMutation,
      bridgeExchangePlaidPublicToken: BridgeExchangePlaidPublicTokenMutation,
      bridgeCreateExternalAccount: BridgeCreateExternalAccountMutation,
      bridgeSetDefaultExternalAccount: BridgeSetDefaultExternalAccountMutation,
      bridgeDeleteExternalAccount: BridgeDeleteExternalAccountMutation,
      bridgeRequestWithdrawal: BridgeRequestWithdrawalMutation,
      bridgeInitiateWithdrawal: BridgeInitiateWithdrawalMutation,
      bridgeCancelWithdrawalRequest: BridgeCancelWithdrawalRequestMutation,
      apiKeyCreate: ApiKeyCreateMutation,
      apiKeyRevoke: ApiKeyRevokeMutation,
      apiKeyRotate: ApiKeyRotateMutation,

      virtualCardStart: VirtualCardStartMutation,
      virtualCardIdentityLink: VirtualCardIdentityLinkMutation,
      virtualCardIssue: VirtualCardIssueMutation,
      virtualCardReveal: VirtualCardRevealMutation,
      virtualCardFreeze: VirtualCardFreezeMutation,
      virtualCardLoad: VirtualCardLoadMutation,
      virtualCardTestAddMoney: VirtualCardTestAddMoneyMutation,
      virtualCardTestPurchase: VirtualCardTestPurchaseMutation,
    },

    atWalletLevel: {
      intraLedgerPaymentSend: IntraLedgerPaymentSendMutation,
      intraLedgerUsdPaymentSend: IntraLedgerUsdPaymentSendMutation,

      lnInvoiceFeeProbe: LnInvoiceFeeProbeMutation,
      lnUsdInvoiceFeeProbe: LnUsdInvoiceFeeProbeMutation,
      lnNoAmountInvoiceFeeProbe: LnNoAmountInvoiceFeeProbeMutation,
      lnNoAmountUsdInvoiceFeeProbe: LnNoAmountUsdInvoiceFeeProbeMutation,

      lnInvoiceCreate: LnInvoiceCreateMutation,
      lnUsdInvoiceCreate: LnUsdInvoiceCreateMutation,
      lnNoAmountInvoiceCreate: LnNoAmountInvoiceCreateMutation,

      lnInvoicePaymentSend: LnInvoicePaymentSendMutation,
      lnNoAmountInvoicePaymentSend: LnNoAmountInvoicePaymentSendMutation,
      lnNoAmountUsdInvoicePaymentSend: LnNoAmountUsdInvoicePaymentSendMutation,
      lnurlPaymentSend: LnurlPaymentSendMutation,

      onChainAddressCreate: OnChainAddressCreateMutation,
      onChainAddressCurrent: OnChainAddressCurrentMutation,
      onChainPaymentSend: OnChainPaymentSendMutation,
      onChainUsdPaymentSend: OnChainUsdPaymentSendMutation,
      onChainUsdPaymentSendAsBtcDenominated:
        OnChainUsdPaymentSendAsBtcDenominatedMutation,
      onChainPaymentSendAll: OnChainPaymentSendAllMutation,

      requestCashout: RequestCashoutMutation,
      initiateCashout: InitiateCashoutMutation,

      walletSplitsSet: WalletSplitsSetMutation,
      walletSplitDelete: WalletSplitDeleteMutation,
    },
  },
}

export const MutationType = GT.Object({
  name: "Mutation",
  fields: {
    ...mutationFields.unauthed,
    ...mutationFields.authed.atAccountLevel,
    ...mutationFields.authed.atWalletLevel,
  },
})
