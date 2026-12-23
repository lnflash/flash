import { ValidationError } from "@domain/shared"
import {
  TransactionRestrictedError,
  LightningPaymentError,
  NotFoundError,
  SelfPaymentError,
  InsufficientBalanceError,
  DbError,
  UnknownClientError,
  InvoiceDecodeError,
  ValidationInternalError,
  TooManyRequestError,
  RouteFindingError,
  InvalidCoordinatesError,
  InvalidBusinessTitleLengthError,
  VerificationCodeError,
  UsernameError,
  DealerOfflineError,
  LndOfflineError,
  PhoneProviderError,
  UnexpectedClientError,
  DealerError,
  PhoneAccountAlreadyExistsError,
  PhoneAccountAlreadyExistsNeedToSweepFundsError,
  PhoneAccountAlreadyExistsCannotUpgradeError,
  EmailUnverifiedError,
  AccountAlreadyHasEmailError,
  PhoneAlreadyExistsError,
  EmailAlreadyExistsError,
  SessionRefreshRequiredError,
  CodeExpiredError,
  UnauthorizedIPForOnboardingError,
  InvalidPhoneMetadataForOnboardingError,
  InvalidPhoneForOnboardingError,
  UnauthorizedIPError,
  UnauthorizedIPMetadataProxyError,
  UnauthorizedIPMetadataCountryError,
  IbexError,
  InvalidLnurlError,
  CustomApolloError,
} from "@graphql/error"
import { baseLogger } from "@services/logger"
import { isBankAccountValidationReason } from "@services/frappe/errors"
import { classifyGridError, type VirtualCardErrorCode } from "@services/grid/errors"

const assertUnreachable = (x: unknown): never => {
  throw new Error(`This should never compile with ${x}`)
}

const bridgeGqlError = ({
  code,
  message,
}: {
  code: string
  message: string
}): CustomApolloError =>
  new CustomApolloError({
    code,
    message,
    forwardToClient: true,
    logger: baseLogger,
  })

// Same shape as the Bridge errors: a stable machine-readable code the app can
// branch on, plus a message that is safe to show as-is.
const bankAccountGqlError = bridgeGqlError

type GridErrorName =
  | "GridError"
  | "GridApiError"
  | "GridTimeoutError"
  | "GridUnavailableError"
  | "GridUnreadableResponseError"
  | "GridDisabledError"
  | "GridTestOnlyError"
  | "GridNotReadyError"
  | "GridInvalidInputError"
  | "GridTermsOutdatedError"
  | "GridCardExistsError"
  | "CardLoadOffError"
  | "CardLoadNotAllowedError"
  | "CardLoadTooSmallError"
  | "CardLoadOverLimitError"
  | "CardLoadNotEnoughCashError"
  | "CardFrozenError"
  | "CardLoadBusyError"
  | "CardLoadCurrencyMismatchError"
  | "CardLoadConflictError"
  | "CardLoadLateOutcomeError"

// The load codes live here, beside the messages, because the app's
// VirtualCardErrorCode type predates them.
type VirtualCardGqlErrorCode =
  | VirtualCardErrorCode
  | "VIRTUAL_CARD_LOAD_OFF"
  | "VIRTUAL_CARD_LOAD_NOT_ALLOWED"
  | "VIRTUAL_CARD_LOAD_TOO_SMALL"
  | "VIRTUAL_CARD_LOAD_OVER_LIMIT"
  | "VIRTUAL_CARD_LOAD_NOT_ENOUGH_CASH"
  | "VIRTUAL_CARD_FROZEN"
  | "VIRTUAL_CARD_LOAD_BUSY"

// Messages never name the provider, and never repeat what it answered.
const VIRTUAL_CARD_ERROR_MESSAGES: Record<VirtualCardGqlErrorCode, string> = {
  VIRTUAL_CARD_DISABLED: "The card is not available on this account",
  VIRTUAL_CARD_NOT_READY: "The card is not ready yet",
  VIRTUAL_CARD_TERMS_NEEDED: "Please review and accept the current card terms",
  VIRTUAL_CARD_IDENTITY_NEEDED: "Please complete identity verification first",
  VIRTUAL_CARD_LIMIT: "You already have a card",
  VIRTUAL_CARD_INVALID_STATE: "The card cannot do that right now",
  VIRTUAL_CARD_UNAVAILABLE: "The card is temporarily unavailable, please try again later",
  VIRTUAL_CARD_TEST_ONLY: "This is only available in a test environment",
  VIRTUAL_CARD_INVALID_INPUT: "Some of the details are not valid",
  VIRTUAL_CARD_LOAD_OFF: "Card loads are not available right now",
  VIRTUAL_CARD_LOAD_NOT_ALLOWED: "Card loads are not available on this account",
  VIRTUAL_CARD_LOAD_TOO_SMALL: "The amount is below the minimum card load",
  VIRTUAL_CARD_LOAD_OVER_LIMIT: "The amount is above the card load limit",
  VIRTUAL_CARD_LOAD_NOT_ENOUGH_CASH: "There is not enough in Cash for this load",
  VIRTUAL_CARD_FROZEN: "The card is frozen",
  VIRTUAL_CARD_LOAD_BUSY: "Another card load is already in progress, please try again",
}

const virtualCardGqlError = (code: VirtualCardGqlErrorCode): CustomApolloError =>
  bridgeGqlError({ code, message: VIRTUAL_CARD_ERROR_MESSAGES[code] })

export const mapError = (error: Error): CustomApolloError => {
  const errorName = error.name as ApplicationErrorKey | GridErrorName
  let message = ""
  switch (errorName) {
    case "WithdrawalLimitsExceededError":
      message = error.message
      return new TransactionRestrictedError({ message, logger: baseLogger })

    case "IntraledgerLimitsExceededError":
      message = error.message
      return new TransactionRestrictedError({ message, logger: baseLogger })

    case "TradeIntraAccountLimitsExceededError":
      message = error.message
      return new TransactionRestrictedError({ message, logger: baseLogger })

    case "InvalidSendAmountError":
      message = error.message || "Amount must be greater than zero"
      return new ValidationInternalError({ message, logger: baseLogger })

    case "SendLimitsUnavailableError":
      message = "Sending is temporarily unavailable, please try again later."
      return new TransactionRestrictedError({ message, logger: baseLogger })

    // ENG-653 payment splits: validation messages are written for the user.
    case "SplitPercentExceededError":
    case "InvalidSplitPercentError":
    case "SplitRuleLimitExceededError":
    case "SplitDestinationNotFoundError":
    case "SelfSplitNotAllowedError":
    case "SplitCurrencyMismatchError":
    case "SplitDuplicateDestinationError":
      message = error.message
      return new ValidationInternalError({ message, logger: baseLogger })

    case "SplitDestinationInactiveError":
      message = "Split destination account is not active"
      return new ValidationInternalError({ message, logger: baseLogger })

    case "SplitRuleNotFoundError":
      message = "Payment split not found"
      return new NotFoundError({ message, logger: baseLogger })

    case "PaymentSplitsDisabledError":
      message = "Payment splits are not available"
      return new ValidationInternalError({ message, logger: baseLogger })

    case "SplitReceiveAccountError":
      message = "Payment splits are temporarily unavailable, please try again later."
      return new UnexpectedClientError({ message, logger: baseLogger })

    case "InternalTransferMarkerError":
      message = "Sending is temporarily unavailable, please try again later."
      return new UnexpectedClientError({ message, logger: baseLogger })

    case "CompletedInvoice":
    case "AlreadyPaidError":
      message = "Invoice is already paid"
      return new LightningPaymentError({ message, logger: baseLogger })

    case "CouldNotFindWalletInvoiceError":
      message = `User tried to pay invoice with hash ${error.message}, but it does not exist`
      return new LightningPaymentError({ message, logger: baseLogger })

    case "NoValidNodeForPubkeyError":
      message = `Temporary failure when trying to pay, please retry payment`
      return new LightningPaymentError({ message, logger: baseLogger })

    case "PaymentAttemptsTimedOutError":
      message = `Temporary failure when trying to pay, please try again later`
      return new LightningPaymentError({ message, logger: baseLogger })

    case "PaymentRejectedByDestinationError":
      message = `Payment was rejected by destination as invalid`
      return new LightningPaymentError({ message, logger: baseLogger })

    case "InvoiceExpiredOrBadPaymentHashError":
      message = `Invoice already expired, or has bad payment hash`
      return new LightningPaymentError({ message, logger: baseLogger })

    case "CouldNotFindUserFromIdError":
      message = `User does not exist for id ${error.message}`
      return new NotFoundError({ message, logger: baseLogger })

    case "CouldNotFindAccountFromIdError":
      message = `Account does not exist for id ${error.message}`
      return new NotFoundError({ message, logger: baseLogger })

    // Same shape as the id/uuid/username siblings: a not-found for whichever
    // user the caller looked up. Admin lookups (accountDetailsByUserPhone,
    // accountDetailsByUserEmail) resolve OTHER users through findByUserId, so
    // this must never read as "your session is unauthenticated". The one site
    // that knows the missing account is the caller's own is the session
    // middleware, which raises AuthenticationError itself.
    case "CouldNotFindAccountFromKratosIdError":
      message = `Account does not exist for user id ${error.message}`
      return new NotFoundError({ message, logger: baseLogger })

    case "CouldNotFindAccountFromUuidError":
      message = `Account does not exist for uuid ${error.message}`
      return new NotFoundError({ message, logger: baseLogger })

    case "CouldNotFindAccountFromUsernameError":
      message = `Account does not exist for username ${error.message}`
      return new NotFoundError({ message, logger: baseLogger })

    case "CouldNotFindAccountFromNpubError":
      message = `Account does not exist for npub ${error.message}`
      return new NotFoundError({ message, logger: baseLogger })

    case "NoNpubToReleaseError":
      message = `Account ${error.message} has no npub linked`
      return new NotFoundError({ message, logger: baseLogger })

    case "NoCashoutHoldToReleaseError":
      message = `Account ${error.message} has no cash-out hold`
      return new NotFoundError({ message, logger: baseLogger })

    case "CouldNotFindMerchantFromUsernameError":
      message = `Merchant does not exist for username ${error.message}`
      return new NotFoundError({ message, logger: baseLogger })

    case "CouldNotFindMerchantFromIdError":
      message = `Merchant does not exist for ID ${error.message}`
      return new NotFoundError({ message, logger: baseLogger })

    case "CouldNotFindTransactionsForAccountError":
      message = "No transactions found for your account."
      return new NotFoundError({ message, logger: baseLogger })

    case "CouldNotFindUserFromPhoneError":
      message = `User does not exist for phone ${error.message}`
      return new NotFoundError({ message, logger: baseLogger })

    case "CouldNotFindUserFromWalletIdError":
      message = `User does not exist for wallet-id ${error.message}`
      return new NotFoundError({ message, logger: baseLogger })

    case "CouldNotFindUserFromEmailError":
      message = `User does not exist for email`
      return new NotFoundError({ message, logger: baseLogger })

    case "ContactNotExistentError":
      message = `Contact does not exist for account ${error.message}`
      return new NotFoundError({ message, logger: baseLogger })

    case "IdentifierNotFoundError":
      message = `Identifier does not exist ${error.message}`
      return new NotFoundError({ message, logger: baseLogger })

    case "SelfPaymentError":
      message = "User tried to pay themselves"
      return new SelfPaymentError({ message, logger: baseLogger })

    case "LnInvoiceMissingPaymentSecretError":
      message = "Invoice is missing its 'payment secret' value"
      return new InvoiceDecodeError({ message, logger: baseLogger })

    case "InvalidChecksumForLnInvoiceError":
      message = "Invoice has an invalid checksum, please check again"
      return new InvoiceDecodeError({ message, logger: baseLogger })

    case "LnPaymentRequestInTransitError":
      message = "There is a pending payment for this invoice"
      return new ValidationInternalError({ message, logger: baseLogger })

    case "InvalidApiKeyNameError":
    case "InvalidApiKeyScopeError":
    case "InvalidApiKeyIpConstraintError":
    case "InvalidApiKeyRateLimitError":
    case "InvalidApiKeyFormatError":
    case "AccountTooNewForApiKeyScopeError":
    case "MaxApiKeysPerAccountError":
    case "InsufficientApiKeyScopeError":
      message = error.message
      return new ValidationInternalError({ message, logger: baseLogger })

    case "ApiKeyExpiredError":
      message = "This API key has expired"
      return new ValidationInternalError({ message, logger: baseLogger })

    case "ApiKeySecretMismatchError":
      message = "Invalid API key"
      return new ValidationInternalError({ message, logger: baseLogger })

    case "ApiKeyIpNotAllowedError":
      message = "API key not allowed from this IP"
      return new ValidationInternalError({ message, logger: baseLogger })

    case "ApiKeyCannotManageApiKeysError":
      message = "API keys cannot be managed while authenticated with an API key"
      return new ValidationInternalError({ message, logger: baseLogger })

    case "SatoshiAmountRequiredError":
      message = "An amount is required to complete payment"
      return new ValidationInternalError({ message, logger: baseLogger })

    case "InvalidSatoshiAmountError":
      message = "A valid satoshi amount is required"
      return new ValidationInternalError({ message, logger: baseLogger })

    case "InvalidBtcPaymentAmountError":
      message = "A valid satoshi amount is required"
      return new ValidationInternalError({ message, logger: baseLogger })

    case "InvalidUsdPaymentAmountError":
      message = "A valid usd amount is required"
      return new ValidationInternalError({ message, logger: baseLogger })

    case "BtcAmountTooLargeError":
      message = "Sats amount passed is too large"
      return new ValidationInternalError({ message, logger: baseLogger })

    case "UsdAmountTooLargeError":
      message = "Usd cents amount passed is too large"
      return new ValidationInternalError({ message, logger: baseLogger })

    case "LnPaymentRequestNonZeroAmountRequiredError":
      message = "Invoice does not have a valid amount to pay"
      return new ValidationInternalError({ message, logger: baseLogger })

    case "LnPaymentRequestZeroAmountRequiredError":
      message = "Invoice must be a zero-amount invoice"
      return new ValidationInternalError({ message, logger: baseLogger })

    // The domain-side twin of the provider error above. Left in the catch-all
    // it rendered a malformed number as "unexpected error, contact support",
    // and echoed the submitted number back inside that message.
    case "InvalidPhoneNumberPhoneProviderError":
    case "InvalidPhoneNumber":
      message = "Phone number is not a valid phone number"
      return new ValidationInternalError({ message, logger: baseLogger })

    case "RestrictedRegionPhoneProviderError":
      message = "Phone number is not from a valid region"
      return new ValidationInternalError({ message, logger: baseLogger })

    // A deliberate policy rejection, not a bug: it must not fall into the
    // catch-all below, which would tell the user to retry and open a ticket.
    case "PhoneCountryNotAllowedError":
      message = "Phone number is not from a valid region"
      return new ValidationInternalError({ message, logger: baseLogger })

    case "PhoneProviderConnectionError":
    case "PhoneProviderUnavailableError":
      message = "Phone provider temporarily unreachable"
      return new PhoneProviderError({ message, logger: baseLogger })

    case "PhoneProviderRateLimitExceededError":
      message = "Too many phone number attempts, please try again in a few minutes."
      return new PhoneProviderError({ message, logger: baseLogger })

    case "RestrictedRecipientPhoneNumberError":
      message =
        "Issue detected with phone number. Please try again later or contact support."
      return new PhoneProviderError({ message, logger: baseLogger })

    case "InvalidOrApprovedVerificationError":
      message =
        "This code has expired or was never requested. Request a new code and try again."
      return new VerificationCodeError({ message, logger: baseLogger })

    case "UnsubscribedRecipientPhoneProviderError":
      message = "Phone number has opted out of receiving messages"
      return new ValidationInternalError({ message, logger: baseLogger })

    case "InvalidContactAlias":
      message = "ContactAlias has incorrect characters or length"
      return new ValidationInternalError({ message, logger: baseLogger })

    case "UsernameSearchRateLimiterExceededError":
      return new TooManyRequestError({
        message: "Too many username searches. Please wait a minute and try again.",
        logger: baseLogger,
      })

    case "PaymentSendRateLimiterExceededError":
      message = "Too many payment attempts, please wait for a while and try again."
      return new TooManyRequestError({ message, logger: baseLogger })

    case "InvoiceCreateRateLimiterExceededError":
    case "InvoiceCreateForRecipientRateLimiterExceededError":
      message = "Too many invoices creation, please wait for a while and try again."
      return new TooManyRequestError({ message, logger: baseLogger })

    case "OnChainAddressCreateRateLimiterExceededError":
      message =
        "Too many onchain addresses creation, please wait for a while and try again."
      return new TooManyRequestError({ message, logger: baseLogger })

    case "PosOnChainAddressCreateRateLimiterExceededError":
    case "PosOnChainAddressCreatePerIpRateLimiterExceededError":
    case "PosOnChainCheckoutIpRateLimiterExceededError":
      message = "Too many checkout requests, please wait for a while and try again."
      return new TooManyRequestError({ message, logger: baseLogger })

    case "BankAccountManageRateLimiterExceededError":
      message = "Too many bank account changes, please wait for a while and try again."
      return new TooManyRequestError({ message, logger: baseLogger })

    case "FygaroCheckoutCreateRateLimiterExceededError":
      message = "Too many card top-up attempts, please wait for a while and try again."
      return new TooManyRequestError({ message, logger: baseLogger })

    case "UserCodeAttemptIdentifierRateLimiterExceededError":
      message = "Too many request code attempts, please wait for a while and try again."
      return new TooManyRequestError({ message, logger: baseLogger })

    case "UserCodeAttemptIpRateLimiterExceededError":
      message =
        "Too many phone code attempts on same network, please wait for a while and try again."
      return new TooManyRequestError({ message, logger: baseLogger })

    case "CreateDeviceAccountIpRateLimiterExceededError":
      message =
        "Too many account creation attempts on same network, please wait for a while and try again."
      return new TooManyRequestError({ message, logger: baseLogger })

    case "PhoneCodeInvalidError":
      message = "Invalid or incorrect code entered."
      return new VerificationCodeError({ message, logger: baseLogger })

    case "EmailCodeInvalidError":
      message = "Invalid or incorrect code entered."
      return new VerificationCodeError({ message, logger: baseLogger })

    case "CouldNotFindAccountFromPhoneError":
      message = "Invalid or incorrect phone entered."
      return new VerificationCodeError({ message, logger: baseLogger })

    case "UserLoginIdentifierRateLimiterExceededError":
      message = "Too many login attempts, please wait for a while and try again."
      return new TooManyRequestError({ message, logger: baseLogger })

    case "EmailValidationSubmittedTooOftenError":
      message = "Too many attempts, please wait for a while and try again."
      return new TooManyRequestError({ message, logger: baseLogger })

    case "UserLoginIpRateLimiterExceededError":
      message =
        "Too many login attempts on same network, please wait for a while and try again."
      return new TooManyRequestError({ message, logger: baseLogger })

    case "InvalidQuizQuestionIdError":
      message = "Invalid quiz question id was passed."
      return new ValidationInternalError({ message, logger: baseLogger })

    case "InvalidPushNotificationSettingError":
      message = "Invalid push notification setting was passed."
      return new ValidationInternalError({ message, logger: baseLogger })

    case "RewardAlreadyPresentError":
      message = "Reward for quiz question was already claimed."
      return new ValidationInternalError({ message, logger: baseLogger })

    case "SubOneCentSatAmountForUsdSelfSendError":
      message = "Amount sent was too low for recipient's usd wallet."
      return new ValidationInternalError({ message, logger: baseLogger })

    case "InvalidPhoneForRewardError":
      message = "Unsupported phone carrier for rewards."
      return new ValidationInternalError({ message, logger: baseLogger })

    case "InvalidIpMetadataError":
      message = "Unsupported IP."
      return new ValidationInternalError({ message, logger: baseLogger })

    case "NoDealerPriceDataAvailableError":
      message = "No price data from dealer to perform USD operation."
      return new DealerError({ message, logger: baseLogger })

    case "NoConnectionToDealerError":
      message = "No connection to dealer to perform USD operation."
      return new DealerOfflineError({ message, logger: baseLogger })

    case "DealerStalePriceError":
      message = "Stale dealer price, can't perform USD operation."
      return new DealerOfflineError({ message, logger: baseLogger })

    case "RouteNotFoundError":
    case "MaxFeeTooLargeForRoutelessPaymentError":
      message = "Unable to find a route for payment."
      return new RouteFindingError({ message, logger: baseLogger })

    case "DestinationMissingDependentFeatureError":
      message = "Unable to pay incompatible recipient."
      return new RouteFindingError({ message, logger: baseLogger })

    case "UnknownNextPeerError":
      message = "Unable to find a route for payment."
      return new RouteFindingError({ message, logger: baseLogger })

    case "ProbeForRouteTimedOutError":
    case "ProbeForRouteTimedOutFromApplicationError":
      message = "Unable to find a route for payment."
      return new RouteFindingError({ message, logger: baseLogger })

    case "PaymentInTransitionError":
      message = "Payment was sent and is still in transition."
      return new LightningPaymentError({ message, logger: baseLogger })

    case "TemporaryChannelFailureError":
    case "TemporaryNodeFailureError":
      message = "Issue with lightning payment, please try again."
      return new LightningPaymentError({ message, logger: baseLogger })

    case "UsernameNotAvailableError":
      message = "username not available"
      return new UsernameError({ message, logger: baseLogger })

    case "UsernameIsImmutableError":
      message = "username is immutable"
      return new UsernameError({ message, logger: baseLogger })

    case "NpubNotAvailableError":
      message = "npub is already linked to another account"
      return new ValidationInternalError({ message, logger: baseLogger })

    case "AccountAlreadyHasNpubError":
      message = "the receiving account already has an npub linked"
      return new ValidationInternalError({ message, logger: baseLogger })

    case "InvalidAccountIdError":
      message = `Invalid account id ${error.message}`
      return new ValidationInternalError({ message, logger: baseLogger })

    case "InvalidWalletId":
      message = "Invalid walletId for account."
      return new ValidationInternalError({ message, logger: baseLogger })

    case "InvalidDisplayCurrencyError":
      message = "Invalid currency."
      return new ValidationInternalError({ message, logger: baseLogger })

    case "MismatchedCurrencyForWalletError":
      message = "Unsupported operation for wallet's currency."
      return new ValidationInternalError({ message, logger: baseLogger })

    case "UnsupportedCurrencyError":
      return new ValidationInternalError({ logger: baseLogger })

    case "InsufficientBalanceError":
    case "InsufficientIbexBalance":
      message = error.message
      return new InsufficientBalanceError({ message, logger: baseLogger })

    case "CaptchaUserFailToPassError":
      message = "Captcha validation failed."
      return new ValidationInternalError({ message, logger: baseLogger })

    case "AmountLessThanFeeError":
    case "LessThanDustThresholdError":
    case "IbexAmountBelowMinimum":
      message = error.message
      return new ValidationInternalError({ message, logger: baseLogger })

    case "OffChainServiceUnavailableError":
    case "OffChainServiceBusyError":
    case "OnChainServiceUnavailableError":
      /* eslint-disable-next-line no-case-declarations */
      const serviceType = errorName.includes("OffChainService") ? "Offchain" : "Onchain"
      message = `${serviceType} action failed, please try again in a few minutes. If the problem persists, please contact support. If you are on regtest, it might because blocks need to be generated so that lnd can be considered active.`
      return new LndOfflineError({ message, logger: baseLogger })

    case "InactiveAccountError":
      message = "Account is inactive."
      return new ValidationInternalError({ message, logger: baseLogger })

    case "InvalidPriceCurrencyError":
      message = "Invalid currency."
      return new ValidationInternalError({ message, logger: baseLogger })

    case "InvalidCoordinatesError":
      return new InvalidCoordinatesError({ logger: baseLogger })

    case "InvalidBusinessTitleLengthError":
      return new InvalidBusinessTitleLengthError({ logger: baseLogger })

    case "CannotConnectToDbError":
    case "DbConnectionClosedError":
      message =
        "Service offline, please try again in a few minutes. If the problem persists, please contact support."
      return new DbError({ message, logger: baseLogger })

    case "InvalidPaginationArgumentsError":
      message = "Invalid pagination arguments"
      return new ValidationInternalError({ message, logger: baseLogger })

    case "AccountHasPositiveBalanceError":
      message =
        "The phone is associated with an existing wallet that has a non zero balance. Sweep the funds and try again."
      return new ValidationInternalError({ message, logger: baseLogger })

    case "PhoneAccountAlreadyExistsError":
      message =
        "Phone Account already exists. Please logout and log back in with your phone account."
      return new PhoneAccountAlreadyExistsError({ message, logger: baseLogger })

    case "PhoneAccountAlreadyExistsNeedToSweepFundsError":
      message =
        "Error phone account already exists. You need to manually sweep funds to your phone account."
      return new PhoneAccountAlreadyExistsNeedToSweepFundsError({
        message,
        logger: baseLogger,
      })

    case "PhoneAccountAlreadyExistsCannotUpgradeError":
      message =
        "Phone number is already registered to another user. Please log out and log in with that phone account."
      return new PhoneAccountAlreadyExistsCannotUpgradeError({
        message,
        logger: baseLogger,
      })

    case "InvalidIdempotencyKeyError":
      message =
        "Invalid format for the provided ImpotencyKey. You must use a UUID-v4 format"
      return new ValidationInternalError({
        message,
        logger: baseLogger,
      })

    case "IdempotencyKeyReuseError":
      message =
        "This idempotency key was already used for a different payment. Use a new key for a new payment."
      return new ValidationInternalError({
        message,
        logger: baseLogger,
      })

    case "EmailUnverifiedError":
      return new EmailUnverifiedError({ logger: baseLogger })

    case "AccountAlreadyHasEmailError":
      return new AccountAlreadyHasEmailError({ logger: baseLogger })

    case "PhoneAlreadyExistsError":
      return new PhoneAlreadyExistsError({ logger: baseLogger })

    // The pre-persist registration hook refused the number (unparsable, or
    // carrier metadata failed validation). A policy answer, not a bug: it
    // must not fall into the catch-all that tells the user to retry.
    case "PhoneNotAllowedForRegistrationError":
      message = "This phone number can't be used to sign up"
      return new ValidationInternalError({ message, logger: baseLogger })

    // Same hook, phone already bound to a users document. The caller is on the
    // sign-up path with no account and no session, so this must not reuse
    // PhoneAlreadyExistsError's "one phone per account" text.
    case "PhoneAlreadyRegisteredError":
      message =
        "This phone number is already registered. Contact support if you can't sign in"
      return new ValidationInternalError({ message, logger: baseLogger })

    case "EmailAlreadyExistsError":
      return new EmailAlreadyExistsError({ logger: baseLogger })

    case "CodeExpiredKratosError":
      return new CodeExpiredError({ logger: baseLogger })

    case "SessionRefreshRequiredError":
      return new SessionRefreshRequiredError({ logger: baseLogger })

    case "UnauthorizedIPForOnboardingError":
      return new UnauthorizedIPForOnboardingError({ logger: baseLogger })

    case "InvalidPhoneMetadataForOnboardingError":
      return new InvalidPhoneMetadataForOnboardingError({ logger: baseLogger })

    case "InvalidPhoneForOnboardingError":
      return new InvalidPhoneForOnboardingError({ logger: baseLogger })

    case "UnauthorizedIPError":
      return new UnauthorizedIPError({ logger: baseLogger })

    case "UnauthorizedIPMetadataProxyError":
      return new UnauthorizedIPMetadataProxyError({ logger: baseLogger })

    case "UnauthorizedIPMetadataCountryError":
      return new UnauthorizedIPMetadataCountryError({ logger: baseLogger })

    case "IbexError":
    case "UnexpectedIbexResponse":
    case "FailedIbexPayment":
      return new IbexError(baseLogger)
    case "OfferNotFound":
      return new NotFoundError({
        message: "Offer not available. Try again.",
        logger: baseLogger,
      })
    // ENG-889: shown to the account holder, so it never says why.
    case "AccountCashoutHeldError":
      return bridgeGqlError({
        code: "CASHOUT_UNAVAILABLE",
        message: "Cash out is unavailable for this account. Please contact support.",
      })

    case "OfferAlreadyExecuted":
      // Mostly a retry after a lost response, so the first execution may have
      // paid, and the client has no cashout id to check (ENG-716). The copy
      // sends the user to their transactions before a new cashout, and stays
      // true when that first execution failed before any money moved.
      return bridgeGqlError({
        code: "OFFER_ALREADY_EXECUTED",
        message:
          "This cashout offer was already submitted and can't be reused. Check your transactions before starting a new cashout.",
      })

    case "BridgeInvalidAmountError":
      message =
        error.message || "Amount must be strictly positive with at most 6 decimal places"
      return bridgeGqlError({
        code: "BRIDGE_INVALID_AMOUNT",
        message,
      })

    case "BridgeBelowMinimumWithdrawalError":
      message = error.message || "Withdrawal amount is below the minimum"
      return bridgeGqlError({
        code: "BRIDGE_BELOW_MINIMUM_WITHDRAWAL",
        message,
      })

    case "BridgeDisabledError":
      message = "Bridge integration is currently disabled"
      return bridgeGqlError({
        code: "BRIDGE_DISABLED",
        message,
      })

    case "BridgeAccountLevelError":
      message = error.message || "Bridge requires at least a Personal account (Level 1+)"
      return bridgeGqlError({
        code: "BRIDGE_ACCOUNT_LEVEL_ERROR",
        message,
      })

    case "BridgeKycEmailNotVerifiedError":
      message =
        error.message ||
        "Verify your email address before starting identity verification."
      return bridgeGqlError({
        code: "BRIDGE_KYC_EMAIL_NOT_VERIFIED",
        message,
      })

    case "BridgeKycEmailInUseError":
      message =
        error.message ||
        "This email is already used for identity verification on another account. Contact support."
      return bridgeGqlError({
        code: "BRIDGE_KYC_EMAIL_IN_USE",
        message,
      })

    case "BridgeKycCountryNotSupportedError":
      message =
        error.message || "US virtual accounts aren't available in your country yet."
      return bridgeGqlError({
        code: "BRIDGE_KYC_COUNTRY_NOT_SUPPORTED",
        message,
      })

    case "BridgeKycPhoneRequiredError":
      message =
        error.message ||
        "Add and verify a phone number before starting identity verification."
      return bridgeGqlError({
        code: "BRIDGE_KYC_PHONE_REQUIRED",
        message,
      })

    case "BridgeKycPendingError":
      message = "KYC verification is pending"
      return bridgeGqlError({
        code: "BRIDGE_KYC_PENDING",
        message,
      })

    case "BridgeKycRejectedError":
      message = "KYC verification was rejected"
      return bridgeGqlError({
        code: "BRIDGE_KYC_REJECTED",
        message,
      })

    case "BridgeKycOffboardedError":
      message = "Your account has been offboarded from Bridge. Please contact support."
      return bridgeGqlError({
        code: "BRIDGE_KYC_OFFBOARDED",
        message,
      })

    case "BridgeKycTierCeilingExceededError":
      message = error.message || "Withdrawal amount exceeds the KYC tier ceiling"
      return bridgeGqlError({
        code: "BRIDGE_KYC_TIER_CEILING_EXCEEDED",
        message,
      })

    case "BridgeCustomerNotFoundError":
      message = "Bridge customer not found"
      return bridgeGqlError({
        code: "BRIDGE_CUSTOMER_NOT_FOUND",
        message,
      })

    case "BridgeInsufficientFundsError":
      message = "Insufficient funds for withdrawal"
      return bridgeGqlError({
        code: "BRIDGE_INSUFFICIENT_FUNDS",
        message,
      })

    case "BridgeWithdrawalNetAmountTooLowError":
      message = error.message || "Withdrawal amount must exceed estimated customer fees"
      return bridgeGqlError({
        code: "BRIDGE_WITHDRAWAL_NET_AMOUNT_TOO_LOW",
        message,
      })

    case "BridgeWithdrawalNotFoundError":
      message = error.message || "Withdrawal request not found"
      return bridgeGqlError({
        code: "BRIDGE_WITHDRAWAL_NOT_FOUND",
        message,
      })

    case "BridgeWithdrawalAlreadyInitiatedError":
      message =
        error.message ||
        "Withdrawal has already been submitted to Bridge and cannot be cancelled"
      return bridgeGqlError({
        code: "BRIDGE_WITHDRAWAL_ALREADY_INITIATED",
        message,
      })

    case "BridgeRateLimitError":
      message = "Rate limit exceeded, please try again later"
      return bridgeGqlError({
        code: "BRIDGE_RATE_LIMIT",
        message,
      })

    case "BridgeTimeoutError":
      message = "Request timed out"
      return bridgeGqlError({
        code: "BRIDGE_TIMEOUT",
        message,
      })

    case "BridgeTransferFailedError":
      message = error.message || "Transfer failed"
      return bridgeGqlError({
        code: "BRIDGE_TRANSFER_FAILED",
        message,
      })

    case "BridgeDepositInstructionsMissingError":
      message =
        error.message ||
        "Bridge did not return crypto deposit instructions for this withdrawal"
      return bridgeGqlError({
        code: "BRIDGE_DEPOSIT_INSTRUCTIONS_MISSING",
        message,
      })

    case "BridgeWebhookValidationError":
      message = "Invalid webhook signature"
      return bridgeGqlError({
        code: "BRIDGE_WEBHOOK_VALIDATION",
        message,
      })

    case "BridgeApiError":
      message = error.message || "Bridge API error"
      return bridgeGqlError({
        code: "BRIDGE_API_ERROR",
        message,
      })

    // Fixed message: error.message carries the JSON parse or undici text.
    case "BridgeUnreadableResponseError":
      return bridgeGqlError({
        code: "BRIDGE_API_ERROR",
        message: "Bridge returned an unreadable response, please try again",
      })

    case "BridgeUnexpectedResponseError":
      return bridgeGqlError({
        code: "BRIDGE_ERROR",
        message: "Bridge returned an unexpected response",
      })

    case "BridgePlaidNotAvailableError":
      message = error.message || "Plaid bank account linking is not available"
      return bridgeGqlError({
        code: "BRIDGE_PLAID_NOT_AVAILABLE",
        message,
      })

    case "FygaroCheckoutDisabledError":
      message = error.message || "Card top-up is currently unavailable"
      return bridgeGqlError({
        code: "FYGARO_CHECKOUT_DISABLED",
        message,
      })

    case "FygaroBelowMinimumError":
      message = error.message || "Amount is below the minimum top-up"
      return bridgeGqlError({
        code: "FYGARO_BELOW_MINIMUM",
        message,
      })

    case "FygaroAboveSinglePaymentLimitError":
      message = error.message || "Amount is above the single top-up limit"
      return bridgeGqlError({
        code: "FYGARO_ABOVE_SINGLE_PAYMENT_LIMIT",
        message,
      })

    case "FygaroDailyAllowanceExceededError":
      message = error.message || "Amount is above your remaining daily top-up allowance"
      return bridgeGqlError({
        code: "FYGARO_DAILY_ALLOWANCE_EXCEEDED",
        message,
      })

    case "FygaroCheckoutAlreadyOpenError":
      message = error.message || "You already have a card top-up link open"
      return bridgeGqlError({
        code: "FYGARO_CHECKOUT_ALREADY_OPEN",
        message,
      })

    case "FygaroAllowanceUnavailableError":
      message = error.message || "Could not check your top-up allowance right now"
      return bridgeGqlError({
        code: "FYGARO_ALLOWANCE_UNAVAILABLE",
        message,
      })

    case "FygaroLevelNotEligibleError":
      message = error.message || "Card top-up isn't available on your account level yet"
      return bridgeGqlError({
        code: "FYGARO_LEVEL_NOT_ELIGIBLE",
        message,
      })

    case "FygaroAccountInactiveError":
      message =
        error.message ||
        "Card top-up isn't available on this account. Please contact support."
      return bridgeGqlError({
        code: "FYGARO_ACCOUNT_INACTIVE",
        message,
      })

    case "BridgeInvalidPlaidTokenError":
      message = error.message || "linkToken and publicToken are required"
      return bridgeGqlError({
        code: "BRIDGE_INVALID_PLAID_TOKEN",
        message,
      })

    case "BridgeError":
      message = error.message || "Bridge API error"
      return bridgeGqlError({ code: "BRIDGE_ERROR", message })

    case "GridDisabledError":
      return virtualCardGqlError("VIRTUAL_CARD_DISABLED")

    case "GridNotReadyError":
      return virtualCardGqlError("VIRTUAL_CARD_NOT_READY")

    case "GridTermsOutdatedError":
      return virtualCardGqlError("VIRTUAL_CARD_TERMS_NEEDED")

    case "GridCardExistsError":
      return virtualCardGqlError("VIRTUAL_CARD_LIMIT")

    case "GridTestOnlyError":
      return virtualCardGqlError("VIRTUAL_CARD_TEST_ONLY")

    case "GridInvalidInputError":
      return virtualCardGqlError("VIRTUAL_CARD_INVALID_INPUT")

    case "GridTimeoutError":
    case "GridUnavailableError":
    case "GridUnreadableResponseError":
      return virtualCardGqlError("VIRTUAL_CARD_UNAVAILABLE")

    // A provider 4xx can still be a known user-facing condition, so each
    // answer goes through the same classifier the app uses.
    case "GridApiError":
      return virtualCardGqlError(classifyGridError(error))

    case "CardLoadOffError":
      return virtualCardGqlError("VIRTUAL_CARD_LOAD_OFF")

    case "CardLoadNotAllowedError":
      return virtualCardGqlError("VIRTUAL_CARD_LOAD_NOT_ALLOWED")

    case "CardLoadTooSmallError":
      return virtualCardGqlError("VIRTUAL_CARD_LOAD_TOO_SMALL")

    case "CardLoadOverLimitError":
      return virtualCardGqlError("VIRTUAL_CARD_LOAD_OVER_LIMIT")

    case "CardLoadNotEnoughCashError":
      return virtualCardGqlError("VIRTUAL_CARD_LOAD_NOT_ENOUGH_CASH")

    case "CardFrozenError":
      return virtualCardGqlError("VIRTUAL_CARD_FROZEN")

    case "CardLoadBusyError":
      return virtualCardGqlError("VIRTUAL_CARD_LOAD_BUSY")

    // Repository errors from the load store: generic, so no class name reaches a client.
    case "CardLoadCurrencyMismatchError":
    case "CardLoadConflictError":
    case "CardLoadLateOutcomeError":
      return virtualCardGqlError("VIRTUAL_CARD_UNAVAILABLE")

    // After every subclass, so the base class is never the one matched.
    case "GridError":
      return virtualCardGqlError("VIRTUAL_CARD_UNAVAILABLE")

    // ----------
    // Unhandled below here
    // ----------
    case "RateLimiterExceededError":
    case "RateLimitError":
    case "RateLimitServiceError":
    case "CouldNotFindUserError":
    case "LedgerError":
    case "LedgerServiceError":
    case "LedgerFacadeError":
    case "LightningError":
    case "BadPaymentDataError":
    case "LnInvoiceDecodeError":
    case "LightningServiceError":
    case "CouldNotDecodeReturnedPaymentRequest":
    case "InvoiceNotFoundError":
    case "LnPaymentPendingError":
    case "LnAlreadyPaidError":
    case "PaymentNotFoundError":
    case "OperationInterruptedError":
    case "InconsistentDataError":
    case "AuthorizationError":
    case "RepositoryError":
    case "PersistError":
    case "DuplicateError":
    case "CouldNotFindError":
    case "CouldNotUpdateError":
    case "ValidationError":
    case "LnRouteValidationError":
    case "BadAmountForRouteError":
    case "InvalidUsername":
    case "InvalidNpubError":
    case "InvalidDeviceId":
    case "InvalidIdentityPassword":
    case "InvalidIdentityUsername":
    case "InvalidTotpCode":
    case "InvalidEmailAddress":
    case "NoContactForUsernameError":
    case "NoWalletExistsForUserError":
    case "NoBtcWalletExistsForAccountError":
    case "LimitsExceededError":
    case "CouldNotFindLightningPaymentFlowError":
    case "NoExpiredLightningPaymentFlowsError":
    case "CouldNotUpdateLightningPaymentFlowError":
    case "CouldNotFindWalletFromIdError":
    case "CouldNotListWalletsFromAccountIdError":
    case "CouldNotFindWalletFromUsernameError":
    case "CouldNotFindWalletFromUsernameAndCurrencyError":
    case "CouldNotFindWalletFromAccountIdAndCurrencyError":
    case "CouldNotFindWalletFromOnChainAddressError":
    case "CouldNotFindWalletFromOnChainAddressesError":
    case "CouldNotFindBtcWalletForAccountError":
    case "CouldNotListWalletsFromWalletCurrencyError":
    case "CouldNotFindWalletOnChainPendingReceiveError":
    case "CouldNotFindLnPaymentFromHashError":
    case "LockError":
    case "LockServiceError":
    case "ResourceAttemptsLockServiceError":
    case "ResourceExpiredLockServiceError":
    case "PriceError":
    case "PriceServiceError":
    case "PriceNotAvailableError":
    case "DealerPriceNotAvailableError":
    case "PriceHistoryNotAvailableError":
    case "PriceCurrenciesNotAvailableError":
    case "OnChainError":
    case "TransactionDecodeError":
    case "OnChainServiceError":
    case "OnChainAddressAlreadyCreatedForRequestIdError":
    case "OnChainAddressNotFoundError":
    case "PayoutNotFoundError":
    case "PayoutDestinationBlocked":
    case "NotificationsError":
    case "NotificationsServiceError":
    case "InvalidDeviceNotificationsServiceError":
    case "DeviceTokensNotRegisteredNotificationsServiceError":
    case "AllDeviceTokensStaleNotificationsServiceError":
    case "NoDeviceAcceptedPushNotificationsServiceError":
    case "RecipientDisabledNotificationsServiceError":
    case "AccountError":
    case "IpFetcherError":
    case "IpFetcherServiceError":
    case "CouldNotFindTransactionError":
    case "CouldNotFindTransactionMetadataError":
    case "CouldNotFindExpectedTransactionMetadataError":
    case "InvalidDocumentIdForDbError":
    case "MismatchedResultForTransactionMetadataQuery":
    case "InvalidLedgerTransactionId":
    case "MultiplePendingPaymentsForHashError":
    case "MissingExpectedDisplayAmountsForTransactionError":
    case "CacheError":
    case "CacheNotAvailableError":
    case "CacheServiceError":
    case "CacheUndefinedError":
    case "PhoneProviderServiceError":
    case "ExpectedPhoneMetadataMissingError":
    case "PhoneCarrierTypeNotAllowedError":
    case "MissingIPMetadataError":
    case "UnauthorizedIPMetadataASNError":
    case "InvalidAccountStatusError":
    case "InvalidOnChainAddress":
    case "InvalidScanDepthAmount":
    case "InsufficientBalanceForRoutingError":
    case "InsufficientBalanceForLnPaymentError":
    case "InvalidLanguageError":
    case "InvalidAccountLevelError":
    case "InvalidAccountLimitTypeError":
    case "InvalidWithdrawFeeError":
    case "InvalidUsdCents":
    case "NonIntegerError":
    case "FeeDifferenceError":
    case "NoTransactionToSettleError":
    case "CorruptLndDbError":
    case "NotImplementedError":
    case "NotReachableError":
    case "DealerPriceError":
    case "DealerPriceServiceError":
    case "InvalidNegativeAmountError":
    case "DomainError":
    case "ErrorLevel":
    case "RankedErrorLevel":
    case "InvalidCurrencyBaseAmountError":
    case "NoTransactionToUpdateError":
    case "BalanceLessThanZeroError":
    case "MissingPhoneError":
    case "InvalidUserId":
    case "InvalidLightningPaymentFlowBuilderStateError":
    case "InvalidOnChainPaymentFlowBuilderStateError":
    case "NonLnPaymentTransactionForPaymentFlowError":
    case "MissingPropsInTransactionForPaymentFlowError":
    case "InvalidZeroAmountPriceRatioInputError":
    case "InvalidCurrencyForWalletError":
    case "InvalidLightningPaymentFlowStateError":
    case "InvalidLedgerTransactionStateError":
    case "BadInputsForFindError":
    case "LnHashPresentInIntraLedgerFlowError":
    case "IntraLedgerHashPresentInLnFlowError":
    case "PubSubError":
    case "PubSubServiceError":
    case "BigIntConversionError":
    case "BigIntFloatConversionError":
    case "SafeWrapperError":
    case "InvalidFeeProbeStateError":
    case "LookupPaymentTimedOutError":
    case "InvalidPubKeyError":
    case "SkipProbeForPubkeyError":
    case "SecretDoesNotMatchAnyExistingHodlInvoiceError":
    case "CaptchaError":
    case "InvalidNonHodlInvoiceError":
    case "InvalidAccountError":
    case "InvalidMinutesError":
    case "InvalidWalletForAccountError":
    case "AuthenticationError":
    case "LikelyNoUserWithThisPhoneExistError":
    case "LikelyUserAlreadyExistError":
    case "CouldNotUnsetPhoneFromUserError":
    case "NotificationsServiceUnreachableServerError":
    case "InvalidDeviceTokenError":
    case "EventAugmentationMissingError":
    case "NoPayloadFoundError":
    case "ExpectedUtxoDetectedPayloadNotFoundError":
    case "ExpectedUtxoDroppedPayloadNotFoundError":
    case "ExpectedUtxoSettledPayloadNotFoundError":
    case "ExpectedPayoutSubmittedPayloadNotFoundError":
    case "ExpectedPayoutCommittedPayloadNotFoundError":
    case "ExpectedPayoutBroadcastPayloadNotFoundError":
    case "ExpectedPayoutSettledPayloadNotFoundError":
    case "UnknownPayloadTypeReceivedError":
    case "ExpectedAddressInfoMissingInEventError":
    case "MissingCreatedAtKratosError":
    case "MissingExpiredAtKratosError":
    case "InvalidIdentitySessionKratosError":
    case "MissingTotpKratosError":
    case "IncompatibleSchemaUpgradeError":
    case "UnknownKratosError":
    case "RegistrationHookFailedError":
    case "BriaEventError":
    case "BriaPayloadError":
    case "KratosError":
    case "AuthenticationKratosError":
    case "ExtendSessionKratosError":
    case "MultipleCurrenciesForSingleCurrencyOperationError":
    case "MattermostError":
    case "CouldNotFindAccountIpError":
    case "InvalidFlowId":
    case "CallbackError":
    case "InvalidUrlError":
    case "MissingSecretForAuthNCallbackError":
    case "InvalidSecretForAuthNCallbackError":
    case "MissingRegistrationPayloadPropertiesError":
    case "UnsupportedSchemaTypeError":
    case "SecretForAuthNCallbackError":
    case "RegistrationPayloadValidationError":
    case "UnauthorizedPhoneError":
    case "PhoneMetadataValidationError":
    case "InvalidCarrierForPhoneMetadataError":
    case "InvalidCarrierTypeForPhoneMetadataError":
    case "InvalidCountryCodeForPhoneMetadataError":
      message = `Unexpected error occurred, please try again or contact support if it persists (code: ${
        error.name
      }${error.message ? ": " + error.message : ""})`
      return new UnexpectedClientError({ message, logger: baseLogger })

    // The webhook provider's own error text (status, headers, body) is not
    // the client's business: name the error, keep the detail for logs.
    case "SvixEventError":
    case "UnknownSvixError":
      message = `Webhook service unavailable, please try again or contact support if it persists (code: ${error.name})`
      return new UnexpectedClientError({ message, logger: baseLogger })

    // parseRepositoryError keeps the Mongo driver text on this error for logs
    // and spans. It names internal collections, indexes and the colliding
    // value, so unlike the catch-all above the message is not interpolated.
    case "DuplicateKeyForPersistError":
      message = `Unexpected error occurred, please try again or contact support if it persists (code: ${error.name})`
      return new UnexpectedClientError({ message, logger: baseLogger })

    case "MissingSessionIdError":
    case "AuthTokenUserIdMismatchError":
      return new UnexpectedClientError({
        message,
        logger: baseLogger,
        forwardToClient: false,
      })

    // ----------
    // Unknown below here
    // ----------
    case "UnknownRouteNotFoundError":
      message = "Unknown error occurred when trying to find a route for payment."
      return new RouteFindingError({ message, logger: baseLogger })

    case "UnknownLnInvoiceDecodeError":
      message = "Invalid lightning request, couldn't decode."
      return new InvoiceDecodeError({ message, logger: baseLogger })

    case "UnknownRepositoryError":
    case "UnknownLedgerError":
      message = `Unknown error occurred (code: ${error.name})`
      return new DbError({ message, logger: baseLogger, level: "fatal" })

    case "UnknownLightningServiceError":
      message = `Unknown error occurred (code: ${error.name})`
      return new LightningPaymentError({ message, logger: baseLogger })

    case "UnknownRateLimitServiceError":
    case "UnknownLockServiceError":
    case "UnknownPriceServiceError":
    case "UnknownOnChainServiceError":
    case "UnknownNotificationsServiceError":
    case "UnknownIpFetcherServiceError":
    case "UnknownCacheServiceError":
    case "UnknownPhoneProviderServiceError":
    case "UnknownDealerPriceServiceError":
    case "UnknownPubSubError":
    case "UnknownBigIntConversionError":
    case "UnknownDomainError":
    case "UnknownBriaEventError":
    case "CouldNotFindAccountError":
    case "UpgradeRequestCreateError":
    case "IdVerificationQueryError":
    case "DecisionReasonQueryError":
      message = `Unknown error occurred (code: ${error.name})`
      return new UnknownClientError({ message, logger: baseLogger })

    case "UpgradeRequestQueryError":
      message = "No upgrade request found for this account"
      return new NotFoundError({ message, logger: baseLogger })

    case "BankAccountUpgradeRequiredError":
      return bankAccountGqlError({
        code: "BANK_ACCOUNT_UPGRADE_REQUIRED",
        message: "Complete your account upgrade before managing bank accounts.",
      })

    case "BankAccountNotOwnedError":
      return bankAccountGqlError({
        code: "BANK_ACCOUNT_NOT_FOUND",
        message: "Bank account not found.",
      })

    case "BankAccountDuplicateNumberError":
      return bankAccountGqlError({
        code: "BANK_ACCOUNT_DUPLICATE_NUMBER",
        message: "A bank account with this account number already exists.",
      })

    case "BankAccountValidationError":
      return bankAccountGqlError({
        code: "BANK_ACCOUNT_INVALID",
        // Allowlisted text only — never whatever ERPNext happened to throw.
        message: isBankAccountValidationReason(error.message)
          ? error.message
          : "The bank account details are not valid.",
      })

    case "BankAccountCreateError":
      message = "We could not add this bank account. Please try again."
      return new UnexpectedClientError({ message, logger: baseLogger })

    case "BankAccountUpdateError":
      message = "We could not update this bank account. Please try again."
      return new UnexpectedClientError({ message, logger: baseLogger })

    case "BankAccountDeleteError":
      message = "We could not delete this bank account. Please try again."
      return new UnexpectedClientError({ message, logger: baseLogger })

    case "BankAccountSetDefaultError":
      message = "We could not change your default bank account. Please try again."
      return new UnexpectedClientError({ message, logger: baseLogger })

    case "BankAccountQueryError":
    case "BanksQueryError":
      message = "We could not load your bank details. Please try again."
      return new UnexpectedClientError({ message, logger: baseLogger })

    case "BankAccountUpdateRequestCreateError":
      message = "We could not submit your bank account update. Please try again."
      return new UnexpectedClientError({ message, logger: baseLogger })

    case "BankAccountUpdateRequestQueryError":
      message = "We could not load your bank account update request. Please try again."
      return new UnexpectedClientError({ message, logger: baseLogger })

    case "ExchangeRateQueryError":
      message =
        "Cashout is temporarily unavailable while we refresh the exchange rate. Please try again shortly."
      return new UnexpectedClientError({ message, logger: baseLogger })

    case "InvalidLnurlError":
      return new InvalidLnurlError({ message: error.message, logger: baseLogger })

    case "InvalidLnurlAmountError":
      return new InvalidLnurlError({ message: error.message, logger: baseLogger })

    case "CashWalletCutoverInProgressError":
      message = "Cash Wallet cutover is in progress. Please try again shortly."
      return new ValidationInternalError({ message, logger: baseLogger })

    case "CashWalletMigrationFailedError":
      message = "Cash Wallet migration needs support review."
      return new ValidationInternalError({ message, logger: baseLogger })

    case "CashWalletCutoverPreflightError":
      message = error.message
      return new ValidationInternalError({ message, logger: baseLogger })

    case "CashWalletCutoverTreasuryInsufficientBalanceError":
      message = error.message
      return new ValidationInternalError({ message, logger: baseLogger })

    case "CashWalletMissingLegacyUsdWalletError":
      message = "Legacy USD Cash Wallet is missing for this account."
      return new ValidationInternalError({ message, logger: baseLogger })

    case "CashWalletMissingUsdtWalletError":
      message = "USDT Cash Wallet is missing for this account."
      return new ValidationInternalError({ message, logger: baseLogger })

    case "InvalidCashWalletCutoverAmountError":
      message = error.message
      return new ValidationInternalError({ message, logger: baseLogger })

    case "InvalidCashWalletMigrationTransitionError":
      message = error.message
      return new ValidationInternalError({ message, logger: baseLogger })

    case "InvalidCashWalletCutoverStateTransitionError":
      message = error.message
      return new ValidationInternalError({ message, logger: baseLogger })

    case "UnknownCaptchaError":
      message = `Unknown error occurred (code: ${error.name}${
        error.message ? ": " + error.message : ""
      })`
      return new UnknownClientError({ message, logger: baseLogger })

    default:
      return assertUnreachable(errorName)
  }
}

// Move to CustomApolloError class?
export const apolloErrorResponse = (e: CustomApolloError): { errors: IError[] } => {
  return {
    errors: [
      {
        message: e.message,
        path: e.path,
        code: e.extensions.code,
      },
    ],
  }
}

export const mapAndParseErrorForGqlResponse = (err: Error): IError => {
  const mappedError = mapError(err)
  return {
    message: mappedError.message,
    path: mappedError.path,
    code: mappedError.extensions.code,
  }
}

export const mapToGqlErrorList = (err: ApplicationError): IError[] => {
  if (err instanceof ValidationError && err.errors)
    return err.errors.map(mapAndParseErrorForGqlResponse)
  else return [mapAndParseErrorForGqlResponse(err)]
}
