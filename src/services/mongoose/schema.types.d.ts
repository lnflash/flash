type ObjectId = import("mongoose").Types.ObjectId

type IPType = {
  provider?: string
  country?: string
  isoCode?: string
  region?: string
  city?: string
  Type?: string
  asn?: string
  proxy?: boolean
}

type OnChainObjectForUser = {
  pubkey: string
  address: string
}

type TwilioObjectForUser = {
  carrier: {
    error_code: string // check this is the right syntax
    mobile_country_code: string
    mobile_network_code: string
    name: string
    type: CarrierType
  }
  countryCode: string
}

type CurrencyObjectForUser = {
  id: string
  ratio: number
}

type ContactObjectForUser = {
  id?: string
  name?: string
  transactionsCount: number
}

type CoordinateRecord = [longitude: number, latitude: number]

type CoordinateObjectForUser = {
  latitude: number
  longitude: number
}

type OnChainMongooseType = {
  pubkey: string
  address: string
}

interface DbMetadataRecord {
  _id: ObjectId
  routingFeeLastEntry: Date
}

interface WalletInvoiceRecord {
  _id: string
  walletId: string
  cents: number
  secret: string
  currency: string
  timestamp: Date
  selfGenerated: boolean
  pubkey: string
  paid: boolean
}

interface AccountRecord {
  _id: ObjectId
  // From the Mongoose document: true when the value is the schema default.
  $isDefault?: (path: string) => boolean
  id: string
  kratosUserId: string

  username: string | null
  npub: Npub | null
  role: string
  erpParty?: string

  level?: number // ?: enum [1, 2]
  statusHistory: AccountStatusHistory

  withdrawFee?: number
  earn: string[]
  contactEnabled: boolean
  contacts: ContactObjectForUser[]
  created_at: Date
  onchain: OnChainObjectForUser[]
  defaultWalletId: WalletId
  displayCurrency?: string
  notificationSettings?: NotificationSettings

  // business:
  title?: string
  coordinates?: CoordinateObjectForUser

  // Bridge integration:
  bridgeCustomerId?: string
  bridgeKycStatus?: "open" | "pending" | "approved" | "rejected" | "offboarded"
  bridgeKycRetry?: { startedAt: Date; seenAt: Date } | null
  bridgeEthereumAddress?: string

  cashoutHold?: {
    reason: string
    source: string
    setAt: Date
    setByUserId?: string
  } | null
  cashoutHoldHistory?: Array<{
    action: "placed" | "released"
    at: Date
    reason?: string
    source?: string
    byUserId?: string
    comment?: string
  }>

  // mongoose in-built functions
  save: () => Promise<AccountRecord>
}

interface CashWalletCutoverConfigRecord {
  _id: string
  state: CashWalletCutoverState
  scheduledAt?: Date
  startedAt?: Date
  completedAt?: Date
  pausedAt?: Date
  pauseReason?: string
  updatedBy?: string
  cutoverVersion: number
  runId?: string
  updatedAt: Date
}

interface CashWalletMigrationRecord {
  _id: string
  accountId: string
  accountUuid?: string
  legacyUsdWalletId: string
  destinationUsdtWalletId: string
  previousDefaultWalletId?: string
  cutoverVersion: number
  runId: string
  status: CashWalletMigrationStatus
  sourceBalanceUsdCents?: string
  destinationAmountUsdtMicros?: string
  destinationStartingBalanceUsdtMicros?: string
  feeAmountUsdCents?: string
  feeAmountUsdtMicros?: string
  balanceMoveInvoicePaymentRequest?: string
  balanceMoveInvoicePaymentHash?: string
  balanceMovePaymentTransactionId?: string
  feeReimbursementInvoicePaymentRequest?: string
  feeReimbursementInvoicePaymentHash?: string
  feeReimbursementPaymentTransactionId?: string
  estimatedFee?: boolean
  idempotencyKey: string
  attempts: number
  lastError?: string
  lockedAt?: Date
  lockedBy?: string
  startedAt?: Date
  completedAt?: Date
  updatedAt: Date
  rollbackRequestedAt?: Date
  rollbackRequestedBy?: string
  rollbackReason?: string
  rollbackFromStatus?: CashWalletMigrationStatus
  rollbackPointerRestoredAt?: Date
  rollbackInvoicePaymentRequest?: string
  rollbackInvoicePaymentHash?: string
  rollbackPaymentTransactionId?: string
  rollbackShortfallUsdtMicros?: string
  rollbackShortfallInvoicePaymentRequest?: string
  rollbackShortfallInvoicePaymentHash?: string
  rollbackShortfallPaymentTransactionId?: string
  rolledBackAt?: Date
}

interface LocationRecord {
  type: "Point"
  coordinates: CoordinateRecord
}

interface MerchantRecord {
  id: string
  username: string
  title: string
  createdAt: Date
  location: LocationRecord
  validated: boolean
}

interface QuizCompletedRecord {
  accountId: string
  quizId: string
  createdAt: Date
}

interface SupportChatRecord {
  accountId: string
  supportChatId: string
  createdAt: Date
}

interface AccountIpsRecord {
  ip: string
  metadata: {
    provider: string
    country: string
    isoCode: string
    region: string
    city: string
    Type: string
    asn: string
    proxy: boolean
  }
  firstConnection: Date
  lastConnection: Date
  _accountId: ObjectId
}

interface UserRecord {
  userId: string
  language?: string
  deviceTokens: string[]
  notificationTopics?: string[]
  phoneMetadata?: TwilioObjectForUser
  phone?: string
  deletedPhones?: string[]
  createdAt: Date
  deviceId?: DeviceId
  deletedEmails?: string[] | undefined
}

type PaymentFlowStateRecord = {
  _id: ObjectId
} & PaymentFlowStateRecordPartial

type PaymentFlowStateRecordPartial = XOR<
  { paymentHash: string },
  { intraLedgerHash: string }
> & {
  senderWalletId: string
  senderWalletCurrency: string
  senderAccountId: string
  settlementMethod: string
  paymentInitiationMethod: string
  createdAt: Date
  paymentSentAndPending: boolean
  descriptionFromInvoice: string
  skipProbeForDestination: boolean

  btcPaymentAmount: number
  usdPaymentAmount: number
  inputAmount: number

  btcProtocolAndBankFee: number
  usdProtocolAndBankFee: number

  recipientWalletId?: string
  recipientWalletCurrency?: string
  recipientAccountId?: string
  recipientPubkey?: string
  recipientUsername?: string
  recipientUserId?: string

  outgoingNodePubkey?: string
  cachedRoute?: RawRoute
}

type PaymentFlowStateRecordIndex = XOR<
  { paymentHash: string },
  { intraLedgerHash: string }
> & {
  senderWalletId: string
  inputAmount: number
}

// ENG-925: an IBEX on-chain receive seen by the webhook before it settles.
// One document per IBEX transactionId. `final` is set on CONFIRMED/FAILED;
// a final document only remains to dedupe pushes until `expireAt`.
type IbexOnChainPendingReceiveRecord = {
  ibexTransactionId: string
  ibexLedgerTransactionId?: string
  walletId: string
  walletCurrency: string
  amount?: number
  currencyId?: number
  transactionTypeId?: number
  amountSat?: number
  feeSat?: number
  txid?: string
  address?: string
  confirmations?: number
  status: string
  final: boolean
  pendingPushSentAt?: Date
  receivedPushSentAt?: Date
  liveStatusRank?: number
  createdAt: Date
  updatedAt: Date
  expireAt: Date
}

type WalletOnChainPendingReceiveRecord = {
  walletId: string
  address: string
  transactionHash: string
  vout: number
  walletAmount: number
  walletFee: number
  walletCurrency: string
  displayAmount: string
  displayFee: string
  displayPriceBase: string
  displayPriceOffset: string
  displayPriceCurrency: string
  createdAt: Date
}
