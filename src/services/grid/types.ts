// Grid (Lightspark) API shapes this job reads, from openapi.yaml (2025-10-13) and checked
// against the sandbox probe of 2026-12-10. Every type is closed: it names exactly the keys
// in work order S02's key lists, so an object literal with a missing, extra or misspelled
// key fails `tsc`. A real response may carry keys outside these types (for example
// `platformCardId`, `processorRef`, `umaAddress`, `email`, `fundingPaymentInstructions`);
// they are never read.

export type GridCurrency = {
  code: string
  decimals: number
  name?: string
  symbol?: string
}

export type GridMoney = {
  amount: number
  currency: GridCurrency
}

export type GridAddress = {
  line1: string
  city: string
  state: string
  postalCode: string
  country: string
}

export type GridConsent = {
  type: string
  termsVersion: string
  acceptedAt: string
  ipAddress: string
  acceptanceMethod: string
}

export type GridEndUserTermsConsent = Omit<GridConsent, "type">

export type GridKycStatus = "UNVERIFIED" | "PENDING" | "APPROVED" | "REJECTED" | "HOLD"

export type GridCustomer = {
  id: string
  platformCustomerId: string
  customerType: string
  fullName: string
  birthDate: string
  nationality: string
  address: GridAddress
  idType: string
  agreementConsents: GridConsent[]
  endUserTermsConsent: GridEndUserTermsConsent
  kycStatus: GridKycStatus
  isDeleted: boolean
  createdAt: string
  updatedAt: string
}

// A request, not a response: it has no fixture. Same keys as the probe's accepted body.
export type GridCreateCustomerRequest = {
  platformCustomerId: string
  customerType: string
  fullName: string
  email: string
  birthDate: string
  nationality: string
  address: GridAddress
  idType: string
  identifier: string
  countryOfIssuance: string
  agreementConsents: GridConsent[]
}

export type GridAgreement = {
  type: string
  version: string
  url: string
}

// `GET /customers/agreements` answers `{data}`, with no page keys.
export type GridAgreementList = {
  data: GridAgreement[]
}

export type GridCardCapabilities = {
  supports3dSecurePassword: boolean
  supportsDigitalWalletTokenization: boolean
  supportsPanReveal: boolean
  supportsVelocityLimits: boolean
}

// Seen in the probe: INTERNAL_FIAT, INTERNAL_CRYPTO, EMBEDDED_WALLET. Grid may add more, so
// the type stays open as a string.
export type GridInternalAccountType = string

export type GridInternalAccount = {
  id: string
  customerId: string
  type: GridInternalAccountType
  status: string
  balance: GridMoney
  totalBalance: GridMoney
  cardCapabilities?: GridCardCapabilities
  createdAt: string
  updatedAt: string
}

export type GridCardStatus =
  | "PENDING_KYC"
  | "PROCESSING"
  | "PENDING_AUTH"
  | "ACTIVE"
  | "FROZEN"
  | "CLOSED"

export type GridCard = {
  id: string
  customerId: string
  status: GridCardStatus
  statusReason?: string
  brand: string
  form: string
  currency: string
  last4: string
  expMonth: number
  expYear: number
  fundingSource: string
  pinStatus: string
  cardCapabilities: GridCardCapabilities
  maxNetworkRiskScore: number | null
  createdAt: string
  updatedAt: string
}

export type GridMerchant = {
  descriptor: string
  mcc: string
  country: string
  city?: string
  state?: string
}

export type GridCardTransactionStatus =
  | "AUTHORIZED"
  | "PARTIALLY_SETTLED"
  | "SETTLED"
  | "DECLINED"
  | "VOIDED"
  | "EXCEPTION"

export type GridCardTransaction = {
  id: string
  cardId: string
  customerId: string
  platformCustomerId: string
  accountId: string
  type: string
  status: GridCardTransactionStatus
  direction: "DEBIT" | "CREDIT"
  merchant: GridMerchant
  description: string
  authorizedAmount: GridMoney
  settledAmount?: GridMoney
  fees: unknown[]
  cardDeclinedReason?: string
  issuerTransactionToken: string
  authorizedAt: string
  createdAt: string
  updatedAt: string
}

export type GridPage<T> = {
  data: T[]
  hasMore: boolean
  nextCursor?: string
  totalCount?: number
}

export type GridRevealResult = {
  panEmbedUrl: string
  expiresAt: string
}

export type GridKycLink = {
  kycUrl: string
  expiresAt?: string
}

export type GridSimulateResult = {
  issuerTransactionToken: string
}

// Grid's error body. The probe's 400s carried `code` and `reason` only.
export type GridErrorBody = {
  code: string
  reason: string
  details?: unknown
}

export type GridWebhookEnvelope<TType extends string = string, TData = unknown> = {
  id: string
  type: TType
  timestamp: string
  data: TData
}

export type GridCardEvent = GridWebhookEnvelope<"CARD.STATUS_CHANGE", GridCard>
export type GridCardTransactionEvent = GridWebhookEnvelope<
  `CARD_TRANSACTION.${string}`,
  GridCardTransaction
>
export type GridCustomerEvent = GridWebhookEnvelope<`CUSTOMER.${string}`, GridCustomer>
export type GridEvent = GridCardEvent | GridCardTransactionEvent | GridCustomerEvent
