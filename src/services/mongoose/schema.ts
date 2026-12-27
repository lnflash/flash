import crypto from "crypto"

import {
  getDefaultAccountsConfig,
  getFeesConfig,
  getDefaultFCMTopics,
  Levels,
} from "@config"
import { AccountStatus, UsernameRegex } from "@domain/accounts"
import { WalletIdRegex, WalletType } from "@domain/wallets"
import { WalletCurrency } from "@domain/shared"
import mongoose from "mongoose"

import { Languages } from "@domain/users"

import { WalletRecord } from "./wallets"

// TODO migration:
// rename InvoiceUser collection to walletInvoice

// mongoose.set("debug", true)

const Schema = mongoose.Schema

// Bridge Record Interfaces
interface IBridgeVirtualAccountRecord {
  accountId: string
  bridgeVirtualAccountId: string
  bankName: string
  routingNumber: string
  accountNumber: string
  accountNumberLast4: string
  createdAt: Date
}

interface IBridgeExternalAccountRecord {
  accountId: string
  bridgeExternalAccountId: string
  bankName: string
  accountNumberLast4: string
  status: "pending" | "verified" | "failed"
  isDefault: boolean
  createdAt: Date
  updatedAt: Date
}

export interface IGridCardholderConsent {
  type: string
  termsVersion: string
  acceptedAt: Date
  ipAddress: string
  method: string
}

export interface IGridCardholderRecord {
  accountId: string
  customerId: string
  // The customer's dollar account. The provider adds it a moment after the customer is
  // created, so a row saved before it existed has none until it is first needed.
  internalAccountId?: string
  kycStatus: string
  consents: IGridCardholderConsent[]
  createdAt: Date
  updatedAt: Date
}

export interface IGridCardRecord {
  // Empty until the provider answers with its card id.
  cardId?: string | null
  accountId: string
  status: string
  live: boolean
  last4?: string
  expMonth?: number
  expYear?: number
  issueKey: string
  gridUpdatedAt?: Date
  createdAt: Date
}

export interface IGridWebhookEventRecord {
  eventId: string
  type: string
  state: "processing" | "done"
  claimedAt: Date
  receivedAt: Date
}

export type GridCardLoadState =
  | "PENDING_DEBIT"
  | "DEBITED"
  | "CREDITING"
  | "CREDITED"
  | "REFUNDING"
  | "REFUNDED"
  | "FAILED"
  | "NEEDS_REVIEW"

export type GridCardLoadPayOutcome = "succeeded" | "failed" | "unknown"

export interface IGridCardLoadDebitRecord {
  paymentHash?: string
  expiresAt?: Date
  payAttemptedAt?: Date
  payOutcome?: GridCardLoadPayOutcome
  transactionId?: string
  at?: Date
}

export interface IGridCardLoadCreditRecord {
  key?: string
  attempts?: number
  firstAttemptAt?: Date
  lastAttemptAt?: Date
  reference?: string
  code?: string
}

export interface IGridCardLoadRefundInvoiceRecord {
  paymentHash?: string
  expiresAt?: Date
  payAttemptedAt?: Date
  payOutcome?: GridCardLoadPayOutcome
}

export interface IGridCardLoadRefundRecord {
  invoices?: IGridCardLoadRefundInvoiceRecord[]
  transactionId?: string
  at?: Date
}

export interface IGridCardLoadLateOutcomeRecord {
  step: string
  outcome: string
  fromState: GridCardLoadState
  paymentHash?: string
  transactionId?: string
  reference?: string
  at: Date
}

export interface IGridCardLoadRecord {
  loadId: string
  accountId: string
  clientKey: string
  amountCents: number
  currency: "USD" | "USDT"
  route: "usdt" | "legacy_usd"
  userWalletId?: string
  flashWalletId?: string
  cardId?: string
  dollarAccountId?: string
  rail?: string
  state: GridCardLoadState
  open: boolean
  version: number
  leaseUntil?: Date
  reviewFrom?: GridCardLoadState
  reviewReason?: string
  failureCode?: string
  debit?: IGridCardLoadDebitRecord
  credit?: IGridCardLoadCreditRecord
  refund?: IGridCardLoadRefundRecord
  // Outcomes of money calls whose write lost to another actor that had already moved the
  // load on. Kept beside the load; they never change its state.
  lateOutcomes?: IGridCardLoadLateOutcomeRecord[]
  createdAt: Date
  updatedAt: Date
}

interface IBridgeWithdrawalRecord {
  accountId: string
  bridgeTransferId?: string
  bridgeDepositAddress?: string
  ibexPayoutId?: string
  ibexTxHash?: string
  amount: string
  currency: string
  status:
    | "pending"
    | "submitted"
    | "usdt_sent"
    | "send_failed"
    | "completed"
    | "failed"
    | "cancelled"
  flashFeePercent: string
  flashFee: string
  estimatedBridgeFeePercent: string
  estimatedBridgeFee: string
  estimatedGasBuffer: string
  estimatedCustomerFee: string
  bridgeDeveloperFee?: string
  bridgeExchangeFee?: string
  subtotalAmount?: string
  finalAmount?: string
  failureReason?: string
  // Set once the Bridge transfer of a send_failed withdrawal is gone (ENG-891).
  bridgeTransferCancelledAt?: Date
  externalAccountId: string
  createdAt: Date
  updatedAt: Date
}

const dbMetadataSchema = new Schema<DbMetadataRecord>({
  routingFeeLastEntry: Date, // TODO: rename to routingRevenueLastEntry
})
export const DbMetadata = mongoose.model("DbMetadata", dbMetadataSchema)

const walletInvoiceSchema = new Schema<WalletInvoiceRecord>({
  _id: { type: String }, // hash of invoice
  walletId: {
    required: true,
    type: String,
    validate: {
      validator: function (v: string) {
        return v.match(WalletIdRegex)
      },
    },
  },

  // Usd quote. sats is attached in the invoice directly.
  // this is the option price given by the dealer
  // is optional, BTC wallet or invoice on USD with no amount doesn't have cents
  cents: {
    type: Number,
    validate: {
      validator: Number.isInteger,
      message: "{VALUE} is not an integer value",
    },
  },

  secret: {
    required: true,
    type: String,
    length: 64,
  },

  currency: {
    required: true,
    type: String,
    enum: Object.values(WalletCurrency),
  },

  timestamp: {
    type: Date,
    default: Date.now,
  },

  selfGenerated: {
    type: Boolean,
    default: true,
  },

  pubkey: {
    type: String,
    required: true,
  },

  paid: {
    type: Boolean,
    default: false,
  },
})

walletInvoiceSchema.index({ walletId: 1, paid: 1 })

export const WalletInvoice = mongoose.model<WalletInvoiceRecord>(
  "InvoiceUser",
  walletInvoiceSchema,
)

const feesConfig = getFeesConfig()

const WalletSchema = new Schema<WalletRecord>({
  id: {
    type: String,
    index: true,
    unique: true,
    required: true,
    default: () => crypto.randomUUID(),
  },
  _accountId: {
    type: Schema.Types.ObjectId,
    ref: "Account",
    index: true,
    required: true,
  },
  type: {
    type: String,
    enum: Object.values(WalletType),
    required: true,
    default: WalletType.Checking,
  },
  currency: {
    type: String,
    enum: Object.values(WalletCurrency),
    required: true,
    default: WalletCurrency.Btc,
  },
  onchain: {
    type: [
      {
        pubkey: String,
        address: {
          type: String,
          // TODO: index?
          required: true,
        },
      },
    ],
    default: [],
  },
  lnurlp: {
    type: String,
  },
})

export const Wallet = mongoose.model<WalletRecord>("Wallet", WalletSchema)

const AccountSchema = new Schema<AccountRecord>(
  {
    id: {
      type: String,
      index: true,
      unique: true,
      sparse: true,
      required: true,
      default: () => crypto.randomUUID(),
    },

    withdrawFee: {
      type: Number,
      default: feesConfig.withdrawDefaultMin,
      min: 0,
    },
    created_at: {
      type: Date,
      default: Date.now,
    },
    earn: {
      type: [String],
      default: [],
    },
    role: {
      type: String,
      // FIXME: role is a mix between 2 things here
      // there can be many users and editors
      // there can be only one dealer, bankowner and funder
      // so we may want different property to differentiate those
      enum: ["user", "editor", "dealer", "bankowner", "funder", "rewards"],
      required: true,
      default: "user",
      // TODO : enforce the fact there can be only one dealer/bankowner/funder
    },

    level: {
      type: Number,
      enum: Levels,
    },

    erpParty: {
      type: String,
      required: false,
    },

    kratosUserId: {
      type: String,
      index: true,
      unique: true,
      sparse: true,
    },

    username: {
      type: String,
      match: [UsernameRegex, "Username can only have alphabets, numbers and underscores"],
      minlength: 3,
      maxlength: 50,
      index: {
        unique: true,
        collation: { locale: "en", strength: 2 },
        partialFilterExpression: { username: { $type: "string" } },
      },
    },
    npub: {
      type: String,
      minlength: 63,
      maxlength: 63,
    },
    contactEnabled: {
      type: Boolean,
      default: true,
    },
    contacts: {
      type: [
        {
          id: {
            type: String,
            collation: { locale: "en", strength: 2 },
          },
          name: {
            type: String,
            // TODO: add constraint here
          },
          transactionsCount: {
            type: Number,
            default: 1,
          },
        },
      ],
      default: [],
    },

    title: {
      type: String,
      minlength: 3,
      maxlength: 100,
    },
    coordinates: {
      type: {
        latitude: {
          type: Number,
        },
        longitude: {
          type: Number,
        },
      },
    },

    statusHistory: {
      type: [
        {
          status: {
            type: String,
            required: true,
            enum: Object.values(AccountStatus),
          },
          updatedAt: {
            type: Date,
            default: Date.now,
            required: true,
          },
          updatedByUserId: {
            type: String,
            required: false,
          },
          comment: {
            type: String,
            required: false,
          },
        },
      ],
      default: [
        {
          status: getDefaultAccountsConfig().initialStatus,
          comment: "Initial Status",
        },
      ],
    },
    notificationSettings: {
      type: {
        push: {
          type: {
            enabled: {
              type: Boolean,
              default: true,
            },
            disabledCategories: {
              type: [String],
              default: [],
            },
          },
        },
      },
    },

    defaultWalletId: {
      type: String,
      index: true,
    },

    displayCurrency: String, // FIXME: should be an enum

    bridgeCustomerId: {
      type: String,
      required: false,
    },
    bridgeKycStatus: {
      type: String,
      enum: [
        "open",
        "not_started",
        "incomplete",
        "awaiting_questionnaire",
        "awaiting_ubo",
        "under_review",
        "paused",
        "approved",
        "rejected",
        "offboarded",
      ],
      required: false,
    },
    // Set when a customer Bridge rejected starts the check again, until the new
    // result is known (see app/bridge/notify-kyc-retry-results).
    bridgeKycRetry: {
      type: new Schema(
        {
          startedAt: { type: Date, required: true },
          seenAt: { type: Date, required: true },
        },
        { _id: false },
      ),
      required: false,
    },
    bridgeEthereumAddress: {
      type: String,
      required: false,
    },

    // ENG-889: while set, CashoutManager refuses to create or execute a cash-out
    // offer for this account. Placed by the Bridge customer status watcher when
    // Bridge restricts or offboards the customer; only ops release it (admin
    // accountReleaseCashoutHold). Absent means no hold.
    cashoutHold: {
      type: new Schema(
        {
          reason: { type: String, required: true },
          source: { type: String, required: true },
          setAt: { type: Date, required: true },
          setByUserId: { type: String, required: false },
        },
        { _id: false },
      ),
      required: false,
    },
    // Every hold placed or released on the account, oldest first, so ops can
    // see who released one and why after the hold itself is gone.
    cashoutHoldHistory: {
      type: [
        {
          _id: false,
          action: { type: String, enum: ["placed", "released"], required: true },
          at: { type: Date, required: true },
          reason: { type: String, required: false },
          source: { type: String, required: false },
          byUserId: { type: String, required: false },
          comment: { type: String, required: false },
        },
      ],
      default: undefined,
    },
  },
  { id: false },
)

AccountSchema.index({
  title: 1,
  coordinates: 1,
})

AccountSchema.index({ bridgeEthereumAddress: 1 }, { sparse: true })

// An npub identifies a customer to the admin/support lookup, so it must resolve
// to exactly one account. `partialFilterExpression` rather than `sparse` — a
// sparse index still indexes documents that hold an explicit `npub: null`, and
// the second such document would collide. Mirrors the `username` index above.
AccountSchema.index(
  { npub: 1 },
  {
    unique: true,
    partialFilterExpression: { npub: { $type: "string" } },
  },
)

export const Account = mongoose.model<AccountRecord>("Account", AccountSchema)

const QuizSchema = new Schema<QuizCompletedRecord>({
  accountId: {
    type: String,
    ref: "Account",
    required: true,
  },
  quizId: {
    type: String,
    required: true,
  },
  createdAt: {
    type: Date,
    default: Date.now,
  },
})

QuizSchema.index({ accountId: 1, quizId: 1 }, { unique: true })

export const Quiz = mongoose.model<QuizCompletedRecord>("Quiz", QuizSchema)

const SupportChatSchema = new Schema<SupportChatRecord>({
  accountId: {
    type: String,
    ref: "Account",
    required: true,
  },
  supportChatId: {
    type: String,
    required: true,
    unique: true,
  },
  createdAt: {
    type: Date,
    default: Date.now,
  },
})

export const SupportChat = mongoose.model<SupportChatRecord>(
  "SupportChat",
  SupportChatSchema,
)

const pointSchema = new Schema<LocationRecord>({
  type: {
    type: String,
    enum: ["Point"],
    required: true,
  },
  coordinates: {
    type: [Number],
    required: true,
  },
})

const MerchantSchema = new Schema<MerchantRecord>({
  id: {
    type: String,
    index: true,
    unique: true,
    sparse: true,
    required: true,
    default: () => crypto.randomUUID(),
  },
  username: {
    type: String,
    required: true,
    index: true,
  },
  title: {
    type: String,
    required: true,
  },
  location: {
    type: pointSchema,
    index: "2dsphere",
    required: true,
  },
  createdAt: {
    type: Date,
    default: Date.now,
  },
  validated: {
    type: Boolean,
    default: false,
    index: true,
  },
})

export const Merchant = mongoose.model<MerchantRecord>("Merchant", MerchantSchema)

const AccountIpsSchema = new Schema<AccountIpsRecord>({
  ip: {
    type: String,
    required: true,
  },
  metadata: {
    type: {
      provider: String,
      country: String,
      isoCode: String,
      region: String,
      city: String,
      //using Type instead of type due to its special status in mongoose
      Type: String,
      asn: String,
      proxy: Boolean,
    },
  },
  firstConnection: {
    type: Date,
    default: Date.now,
  },
  lastConnection: Date,
  _accountId: {
    type: Schema.Types.ObjectId,
    ref: "Account",
    index: true,
    required: true,
  },
})

export const AccountIps = mongoose.model<AccountIpsRecord>("AccountIp", AccountIpsSchema)

AccountIpsSchema.index({
  _accountId: 1,
  ip: 1,
})

// The edge guard asks who else uses an address.
AccountIpsSchema.index({ ip: 1 })

const UserSchema = new Schema(
  {
    createdAt: {
      type: Date,
      default: Date.now,
    },
    userId: {
      type: String,
      required: true,
      index: true,
    },
    language: {
      type: String,
      enum: [...Languages, ""],
      default: "",
    },
    deviceTokens: {
      type: [String],
      default: [],
    },
    notificationTopics: {
      type: [String],
      default: getDefaultFCMTopics(),
    },
    phoneMetadata: {
      type: {
        carrier: {
          error_code: String, // check this is the right syntax
          mobile_country_code: String,
          mobile_network_code: String,
          name: String,
          type: {
            types: String,
            enum: ["landline", "voip", "mobile"],
          },
        },
        countryCode: String,
      },
      default: undefined,
    },
    phone: {
      type: String,
      index: true,
      unique: true,
      sparse: true,
    },
    deletedPhones: {
      type: [String],
    },
    deviceId: {
      type: String,
    },
    deletedEmail: {
      type: [String],
    },
  },
  { id: false },
)

export const User = mongoose.model<UserRecord>("User", UserSchema)

const paymentFlowStateSchema = new Schema<PaymentFlowStateRecord>(
  {
    senderWalletId: { type: String, required: true },
    senderWalletCurrency: { type: String, required: true },
    senderAccountId: { type: String, required: true },
    settlementMethod: { type: String, required: true },
    paymentInitiationMethod: { type: String, required: true },
    paymentHash: String,
    intraLedgerHash: String,
    createdAt: { type: Date, required: true },
    paymentSentAndPending: { type: Boolean, required: true },
    descriptionFromInvoice: String,

    btcPaymentAmount: { type: Number, required: true },
    usdPaymentAmount: { type: Number, required: true },
    inputAmount: { type: Number, required: true },

    btcProtocolAndBankFee: { type: Number, required: true },
    usdProtocolAndBankFee: { type: Number, required: true },

    recipientWalletId: String,
    recipientWalletCurrency: String,
    recipientAccountId: String,
    recipientPubkey: String,
    recipientUsername: String,
    recipientUserId: String,

    outgoingNodePubkey: String,
    cachedRoute: Schema.Types.Mixed,
  },
  { id: false },
)

paymentFlowStateSchema.index({
  paymentHash: 1,
})

export const PaymentFlowState = mongoose.model(
  "Payment_Flow_State",
  paymentFlowStateSchema,
)

const WalletOnChainPendingReceiveSchema = new Schema<WalletOnChainPendingReceiveRecord>(
  {
    walletId: { type: String, required: true },
    address: { type: String, required: true },
    transactionHash: { type: String, required: true },
    vout: { type: Number, required: true },
    walletAmount: { type: Number, required: true },
    walletFee: { type: Number, required: true },
    walletCurrency: { type: String, required: true },

    displayAmount: { type: String, required: true },
    displayFee: { type: String, required: true },
    displayPriceBase: { type: String, required: true },
    displayPriceOffset: { type: String, required: true },
    displayPriceCurrency: { type: String, required: true },

    createdAt: { type: Date, default: Date.now },
  },
  { id: false },
)

WalletOnChainPendingReceiveSchema.index({ walletId: 1, createdAt: -1 })
WalletOnChainPendingReceiveSchema.index({ transactionHash: 1, vout: 1 }, { unique: true })

export const WalletOnChainPendingReceive =
  mongoose.model<WalletOnChainPendingReceiveRecord>(
    "WalletOnChainPendingReceive",
    WalletOnChainPendingReceiveSchema,
  )

const IbexOnChainPendingReceiveSchema = new Schema<IbexOnChainPendingReceiveRecord>(
  {
    ibexTransactionId: { type: String, required: true },
    ibexLedgerTransactionId: String,
    walletId: { type: String, required: true },
    walletCurrency: { type: String, required: true },
    amount: Number,
    currencyId: Number,
    transactionTypeId: Number,
    amountSat: Number,
    feeSat: Number,
    txid: String,
    address: String,
    confirmations: Number,
    status: { type: String, required: true },
    final: { type: Boolean, required: true, default: false },
    pendingPushSentAt: Date,
    receivedPushSentAt: Date,
    // The furthest live status pushed: 1 seen, 2 in a block, 3 final.
    liveStatusRank: Number,
    createdAt: { type: Date, required: true },
    updatedAt: { type: Date, required: true },
    expireAt: { type: Date, required: true },
  },
  { id: false },
)

IbexOnChainPendingReceiveSchema.index({ ibexTransactionId: 1 }, { unique: true })
IbexOnChainPendingReceiveSchema.index({ walletId: 1, final: 1, createdAt: -1 })
// Records clean themselves up: a final one soon after settlement, an open one
// that IBEX never finalized after a long silence (see the repository).
IbexOnChainPendingReceiveSchema.index({ expireAt: 1 }, { expireAfterSeconds: 0 })

export const IbexOnChainPendingReceive = mongoose.model<IbexOnChainPendingReceiveRecord>(
  "IbexOnChainPendingReceive",
  IbexOnChainPendingReceiveSchema,
)

const CashWalletCutoverConfigSchema = new Schema<CashWalletCutoverConfigRecord>({
  _id: { type: String, default: "cash_wallet_cutover" },
  state: { type: String, enum: ["pre", "in_progress", "complete"], required: true },
  scheduledAt: Date,
  startedAt: Date,
  completedAt: Date,
  pausedAt: Date,
  pauseReason: String,
  updatedBy: String,
  cutoverVersion: { type: Number, required: true, default: 1 },
  runId: String,
  updatedAt: { type: Date, default: Date.now },
})

export const CashWalletCutoverConfig = mongoose.model<CashWalletCutoverConfigRecord>(
  "CashWalletCutoverConfig",
  CashWalletCutoverConfigSchema,
)

const CashWalletMigrationSchema = new Schema<CashWalletMigrationRecord>({
  _id: { type: String, required: true },
  accountId: { type: String, required: true, index: true },
  accountUuid: String,
  legacyUsdWalletId: { type: String, required: true },
  destinationUsdtWalletId: { type: String, required: true },
  previousDefaultWalletId: String,
  cutoverVersion: { type: Number, required: true, index: true },
  runId: { type: String, required: true, index: true },
  status: { type: String, required: true, index: true },
  sourceBalanceUsdCents: String,
  destinationAmountUsdtMicros: String,
  destinationStartingBalanceUsdtMicros: String,
  feeAmountUsdCents: String,
  feeAmountUsdtMicros: String,
  balanceMoveInvoicePaymentRequest: String,
  balanceMoveInvoicePaymentHash: String,
  balanceMovePaymentTransactionId: String,
  feeReimbursementInvoicePaymentRequest: String,
  feeReimbursementInvoicePaymentHash: String,
  feeReimbursementPaymentTransactionId: String,
  estimatedFee: Boolean,
  idempotencyKey: { type: String, required: true },
  attempts: { type: Number, default: 0 },
  lastError: String,
  lockedAt: Date,
  lockedBy: String,
  startedAt: Date,
  completedAt: Date,
  updatedAt: { type: Date, default: Date.now, index: true },
  rollbackRequestedAt: Date,
  rollbackRequestedBy: String,
  rollbackReason: String,
  rollbackFromStatus: String,
  rollbackPointerRestoredAt: Date,
  rollbackInvoicePaymentRequest: String,
  rollbackInvoicePaymentHash: String,
  rollbackPaymentTransactionId: String,
  rollbackShortfallUsdtMicros: String,
  rollbackShortfallInvoicePaymentRequest: String,
  rollbackShortfallInvoicePaymentHash: String,
  rollbackShortfallPaymentTransactionId: String,
  rolledBackAt: Date,
})

CashWalletMigrationSchema.index({ accountId: 1, runId: 1 }, { unique: true })
CashWalletMigrationSchema.index({ idempotencyKey: 1 }, { unique: true })
CashWalletMigrationSchema.index({ cutoverVersion: 1, status: 1, updatedAt: 1 })
CashWalletMigrationSchema.index({ runId: 1, status: 1 })
CashWalletMigrationSchema.index({ lockedAt: 1 })

export const CashWalletMigration = mongoose.model<CashWalletMigrationRecord>(
  "CashWalletMigration",
  CashWalletMigrationSchema,
)

const BridgeVirtualAccountSchema = new Schema<IBridgeVirtualAccountRecord>({
  // unique: true enforces one VA per account at the DB layer — idempotency guard
  accountId: { type: String, required: true, unique: true },
  bridgeVirtualAccountId: { type: String, required: true, unique: true },
  bankName: { type: String, required: true },
  routingNumber: { type: String, required: true },
  accountNumber: { type: String, required: true },
  accountNumberLast4: { type: String, required: true },
  createdAt: { type: Date, default: Date.now },
})

const BridgeExternalAccountSchema = new Schema<IBridgeExternalAccountRecord>({
  accountId: { type: String, required: true, index: true },
  bridgeExternalAccountId: { type: String, required: true, unique: true },
  bankName: { type: String, required: true },
  accountNumberLast4: { type: String, required: true },
  status: { type: String, enum: ["pending", "verified", "failed"], default: "pending" },
  isDefault: { type: Boolean, default: false },
  createdAt: { type: Date, default: Date.now },
  updatedAt: { type: Date, default: Date.now },
})

// CRIT-2 (ENG-281): Compound index enforces that a given bridgeExternalAccountId
// can only be associated with one accountId at the DB layer, preventing cross-account
// withdrawal attacks even if application-layer ownership checks are bypassed.
BridgeExternalAccountSchema.index(
  { accountId: 1, bridgeExternalAccountId: 1 },
  { unique: true },
)

const BridgeWithdrawalSchema = new Schema<IBridgeWithdrawalRecord>({
  accountId: { type: String, required: true, index: true },
  bridgeTransferId: { type: String, unique: true, sparse: true },
  bridgeDepositAddress: { type: String },
  ibexPayoutId: { type: String, unique: true, sparse: true },
  ibexTxHash: { type: String },
  amount: { type: String, required: true },
  currency: { type: String, required: true },
  status: {
    type: String,
    enum: [
      "pending",
      "submitted",
      "usdt_sent",
      "send_failed",
      "completed",
      "failed",
      "cancelled",
    ],
    default: "pending",
  },
  flashFeePercent: { type: String, required: true },
  flashFee: { type: String, required: true },
  estimatedBridgeFeePercent: { type: String, required: true },
  estimatedBridgeFee: { type: String, required: true },
  estimatedGasBuffer: { type: String, required: true },
  estimatedCustomerFee: { type: String, required: true },
  bridgeDeveloperFee: { type: String },
  bridgeExchangeFee: { type: String },
  subtotalAmount: { type: String },
  finalAmount: { type: String },
  failureReason: { type: String, maxlength: 512 },
  bridgeTransferCancelledAt: { type: Date },
  externalAccountId: { type: String, required: true },
  createdAt: { type: Date, default: Date.now },
  updatedAt: { type: Date, default: Date.now },
})

// At most one pending row per (account, destination, amount, currency). Partial filter must
// not use $exists:false — MongoDB rejects it for partial indexes ("$not ... $exists").
// "pending" alone is enough: completed/failed rows are excluded so the same tuple can repeat
// after a terminal status.
BridgeWithdrawalSchema.index(
  { accountId: 1, externalAccountId: 1, amount: 1, currency: 1 },
  {
    unique: true,
    partialFilterExpression: { status: "pending" },
  },
)

const BridgeDepositsSchema = new Schema({
  eventId: { type: String, required: true, unique: true },
  transferId: { type: String, required: true },
  customerId: { type: String, required: true },
  state: { type: String, required: true },
  amount: { type: String, required: true },
  currency: { type: String, required: true },
  subtotalAmount: { type: String },
  developerFee: { type: String, required: true, default: "0" },
  initialAmount: { type: String },
  finalAmount: { type: String },
  destinationTxHash: { type: String },
  createdAt: { type: Date, default: Date.now },
})

BridgeDepositsSchema.index({ transferId: 1 })
BridgeDepositsSchema.index({ customerId: 1, createdAt: -1 })

export const BridgeDeposits = mongoose.model("BridgeDeposits", BridgeDepositsSchema)

const IbexCryptoReceiveSchema = new Schema({
  txHash: { type: String, required: true, unique: true },
  address: { type: String, required: true },
  amount: { type: String, required: true },
  currency: { type: String, required: true },
  network: { type: String, required: true },
  accountId: { type: String },
  receivedAt: { type: Date, default: Date.now },
  // The IBEX transaction that credited this receive, when known (ENG-891).
  ibexTransactionId: { type: String },
  // Set once every step of recordIbexCryptoReceive succeeded; a receive
  // without it is retried by the next delivery or matcher run.
  processedAt: { type: Date },
})

IbexCryptoReceiveSchema.index({ receivedAt: -1 })
IbexCryptoReceiveSchema.index({ address: 1, receivedAt: -1 })

export const IbexCryptoReceive = mongoose.model(
  "IbexCryptoReceive",
  IbexCryptoReceiveSchema,
)

const BridgeReconciliationOrphanSchema = new Schema({
  orphanKey: { type: String, required: true, unique: true },
  orphanType: {
    type: String,
    enum: [
      "bridge_without_ibex",
      "ibex_without_bridge",
      "bridge_transfer_without_ibex_send",
      "ibex_send_without_bridge_settlement",
    ],
    required: true,
  },
  status: {
    type: String,
    enum: ["unmatched", "resolved"],
    default: "unmatched",
    required: true,
  },
  transferId: { type: String },
  txHash: { type: String },
  bridgeEventId: { type: String },
  customerId: { type: String },
  amount: { type: String },
  currency: { type: String },
  triageContext: { type: Schema.Types.Mixed, required: true },
  detectedAt: { type: Date, default: Date.now },
  resolvedAt: { type: Date },
})

BridgeReconciliationOrphanSchema.index({ orphanType: 1, detectedAt: -1 })
BridgeReconciliationOrphanSchema.index({ detectedAt: -1 })
BridgeReconciliationOrphanSchema.index({ status: 1, detectedAt: -1 })
BridgeReconciliationOrphanSchema.index({ txHash: 1 })

export const BridgeReconciliationOrphan = mongoose.model(
  "BridgeReconciliationOrphan",
  BridgeReconciliationOrphanSchema,
)

// ENG-889: Bridge funds requests (sender-bank recalls) already handled by the
// cron watcher. Bridge sends no webhook for these, so the watcher polls and
// this collection is how a restart knows which ones it has alerted on. The
// per-step timestamps let a run retry only the steps that failed before.
const BridgeFundsRequestSchema = new Schema({
  fundsRequestId: { type: String, required: true, unique: true },
  depositId: { type: String },
  customerId: { type: String },
  amount: { type: String },
  currency: { type: String },
  paymentRail: { type: String },
  fraud: { type: Boolean, required: true, default: false },
  noticeDate: { type: String },
  raw: { type: Schema.Types.Mixed },
  firstSeenAt: { type: Date, default: Date.now },
  accountId: { type: String },
  // ERPNext deposit row noted ("updated" / "already_recorded"), or why not yet.
  erpnextOutcome: { type: String },
  erpnextRecordedAt: { type: Date },
  // Fraud recalls only: "locked" / "already_locked" / "account_closed" /
  // "account_not_found" end the step; "lookup_failed" / "lock_failed" retry.
  lockOutcome: { type: String },
  lockDoneAt: { type: Date },
  // When ops were paged for this request. Set after the page is sent, so a run
  // that dies before paging leaves it empty and the next run pages.
  alertedAt: { type: Date },
  updatedAt: { type: Date, default: Date.now },
})

BridgeFundsRequestSchema.index({ customerId: 1, firstSeenAt: -1 })
BridgeFundsRequestSchema.index({ depositId: 1 })

export const BridgeFundsRequest = mongoose.model(
  "BridgeFundsRequest",
  BridgeFundsRequestSchema,
)

// ENG-889: the last Bridge customer status the hourly watcher saw, one record
// per Bridge customer. A change against this record is what the watcher alerts
// on (and, into deposits_restricted or offboarded, holds cash-outs for). Runs
// fill it without alerting until a full seed has written the baseline marker
// (customerId "__baseline_complete__", see bridge-customer-status.ts).
const BridgeCustomerStatusSchema = new Schema({
  customerId: { type: String, required: true, unique: true },
  status: { type: String, required: true },
  previousStatus: { type: String },
  accountId: { type: String },
  firstSeenAt: { type: Date, default: Date.now },
  statusChangedAt: { type: Date, default: Date.now },
  updatedAt: { type: Date, default: Date.now },
})

BridgeCustomerStatusSchema.index({ status: 1 })

export const BridgeCustomerStatus = mongoose.model(
  "BridgeCustomerStatus",
  BridgeCustomerStatusSchema,
)

// ENG-653: Flash-native payment splits. One rule = "pay `percent` of every
// trigger-eligible receive on `walletId` to `destinationWalletId`".
const PaymentSplitRuleSchema = new Schema({
  walletId: { type: String, required: true },
  destinationWalletId: { type: String, required: true },
  percent: { type: Number, required: true, min: 1, max: 100 },
  enabled: { type: Boolean, required: true, default: true },
  createdAt: { type: Date, required: true, default: Date.now },
  updatedAt: { type: Date, required: true, default: Date.now },
})

PaymentSplitRuleSchema.index({ walletId: 1, enabled: 1 })

export const PaymentSplitRule = mongoose.model("PaymentSplitRule", PaymentSplitRuleSchema)

// ENG-717: one row per wallet with (or previously with) split rules — the
// Flash-owned IBEX account external receives are minted on so no user wallet
// ever holds the gross. Permanent per wallet (decision 4): created lazily by
// walletSplitsSet, never deleted. After the last rule is deleted the shadow
// keeps its residue, which the split reconcile drains to the merchant.
const SplitReceiveAccountSchema = new Schema({
  // The Flash wallet the shadow backs (Wallet.id == the merchant's own IBEX
  // account id).
  walletId: { type: String, required: true },
  // The shadow IBEX account id.
  ibexAccountId: { type: String, required: true },
  currency: { type: String, required: true },
  // The IBEX LNURL-pay created on the shadow account, served for the wallet's
  // Lightning address while it has enabled rules.
  lnurlp: { type: String },
  createdAt: { type: Date, required: true, default: Date.now },
  updatedAt: { type: Date, required: true, default: Date.now },
})

SplitReceiveAccountSchema.index({ walletId: 1 }, { unique: true })
SplitReceiveAccountSchema.index({ ibexAccountId: 1 }, { unique: true })

export const SplitReceiveAccount = mongoose.model(
  "SplitReceiveAccount",
  SplitReceiveAccountSchema,
)

// One row per (receive, payout target). The unique (triggerKey, legKind,
// destinationWalletId) index is the dedupe between the webhook and the
// reconcile cron, and between webhook replays: a second insert for the same
// receive is a duplicate-key no-op. It is keyed on the payout target, not the
// rule id, because walletSplitsSet replaces every rule with a fresh _id: a
// replay after the merchant re-saves (or deletes and re-adds) the same split
// must still be a duplicate, not a second payout. A wallet's rules never
// repeat a destination (SplitDuplicateDestinationError), and a receive has
// exactly one net leg, so the legKind in the key keeps the net leg from
// colliding with a share leg to the same wallet.
//
// v1 rows carried no legKind and a (triggerKey, walletId, destinationWalletId)
// unique index; every v1 row is terminal in prod, so the 2026-10 migration
// drops the old index and this schema declares the replacement.
const PaymentSplitExecutionSchema = new Schema({
  triggerKey: { type: String, required: true },
  ruleId: { type: String, required: true },
  // Which leg of the settle this row pays.
  legKind: {
    type: String,
    enum: ["share", "net"],
    required: true,
  },
  walletId: { type: String, required: true },
  // The shadow receive account the leg is paid FROM (the IBEX account the
  // receive settled on).
  sourceIbexAccountId: { type: String, required: true },
  destinationWalletId: { type: String, required: true },
  currency: { type: String, required: true },
  // The gross receive amount in the source wallet's minor units
  // (cents / micros).
  grossMinor: { type: String, required: true },
  shareCents: { type: Number, required: true },
  status: {
    type: String,
    enum: ["pending", "sending", "sent", "ibex_pending", "failed", "unknown"],
    required: true,
  },
  attempts: { type: Number, required: true, default: 0 },
  nextAttemptAt: { type: Date, required: true, default: Date.now },
  lastError: { type: String },
  createdAt: { type: Date, required: true, default: Date.now },
  updatedAt: { type: Date, required: true, default: Date.now },
})

PaymentSplitExecutionSchema.index(
  { triggerKey: 1, legKind: 1, destinationWalletId: 1 },
  { unique: true },
)
PaymentSplitExecutionSchema.index({ status: 1, nextAttemptAt: 1 })

export const PaymentSplitExecution = mongoose.model(
  "PaymentSplitExecution",
  PaymentSplitExecutionSchema,
)

// Payment hashes of invoices Flash minted for itself: the recipient side of an
// intraledger send (P2P, Fygaro top-up credits, referral payouts, split
// payouts) and of cash-wallet cutover moves, plus every bolt11 / LNURL a Flash
// user pays (the payee may be another Flash wallet). A receive whose hash is
// here never triggers payment splits. TTL must stay above the split reconcile
// lookback (cronIntervalMs plus margin).
export const INTERNAL_TRANSFER_INVOICE_TTL_SECONDS = 30 * 24 * 60 * 60

const InternalTransferInvoiceSchema = new Schema({
  paymentHash: { type: String, required: true },
  senderWalletId: { type: String },
  // Unknown for ln-send / lnurl-send: Flash only knows the payer.
  recipientWalletId: { type: String },
  origin: {
    type: String,
    enum: ["intraledger", "cutover", "ln-send", "lnurl-send", "split"],
    required: true,
  },
  createdAt: { type: Date, required: true, default: Date.now },
  // ln-send only, for reading the send's outcome back
  // (lnInvoicePaymentSendStatus). See app/payments/ln-send-status.ts.
  // Every IBEX transaction this sender's attempts on the hash became.
  ibexTransactionIds: { type: [String], default: undefined },
  // Attempts handed to IBEX whose answer named no transaction and was not an
  // outright refusal: their outcome cannot be read back.
  openAttempts: { type: Number },
  // Set once IBEX reports one of the transactions settled. Never unset.
  sendStatus: { type: String, enum: ["success"] },
  // The last answer read from IBEX and when, so polling does not reach IBEX
  // more than once in a short window. Dropped when a new attempt starts.
  lastReadStatus: { type: String, enum: ["pending", "failed"] },
  lastReadAt: { type: Date },
  // Set when the send's own answer was "pending", so the user is told how it
  // ended (app/payments/notify-ln-send-outcomes.ts). Unset once that push is
  // claimed, together with outcomeNotifiedAt being set.
  outcomeNotifyPending: { type: Boolean },
  // When the pending answer was given (a retry of an old invoice gets a fresh
  // one), and when the outcome loop may next read this send.
  outcomeNotifyPendingAt: { type: Date },
  outcomeCheckAfter: { type: Date },
  outcomeNotifiedAt: { type: Date },
})

// One marker per (hash, sender, origin), not per hash: two Flash wallets may
// pay the same bolt11, and each must own a row it alone can withdraw when its
// own payment is rejected. A hash is internal while ANY row for it exists
// (isInternalTransferInvoice), served by this index's paymentHash prefix.
// Rows without a sender (cutover) index senderWalletId as null, so a repeat
// of the same hash and origin still collapses to one row.
InternalTransferInvoiceSchema.index(
  { paymentHash: 1, senderWalletId: 1, origin: 1 },
  { unique: true },
)

InternalTransferInvoiceSchema.index(
  { createdAt: 1 },
  { expireAfterSeconds: INTERNAL_TRANSFER_INVOICE_TTL_SECONDS },
)

// The outcome loop's scan: only sends still waiting for their outcome push.
InternalTransferInvoiceSchema.index(
  { outcomeNotifyPending: 1, outcomeCheckAfter: 1 },
  { partialFilterExpression: { outcomeNotifyPending: true } },
)

export const InternalTransferInvoice = mongoose.model(
  "InternalTransferInvoice",
  InternalTransferInvoiceSchema,
)

// Flash-to-Flash Lightning transfers whose payer AND payee are proven, kept
// past the InternalTransferInvoice TTL so history can keep naming the
// counterparty. Written only from evidence: the intraledger send path after
// IBEX reports the payment succeeded ("send"), or the history reader after it
// matched the payer's own IBEX send row to the payee's receive row by payment
// hash ("history-pair"). Never from memo, amount or time.
const VerifiedFlashTransferSchema = new Schema({
  paymentHash: { type: String, required: true },
  senderWalletId: { type: String, required: true },
  recipientWalletId: { type: String, required: true },
  source: {
    type: String,
    enum: ["send", "history-pair"],
    required: true,
  },
  createdAt: { type: Date, required: true, default: Date.now },
})

VerifiedFlashTransferSchema.index({ paymentHash: 1 }, { unique: true })

export const VerifiedFlashTransfer = mongoose.model(
  "VerifiedFlashTransfer",
  VerifiedFlashTransferSchema,
)

const BridgeReplaySchema = new Schema({
  eventId: { type: String, required: true },
  eventType: { type: String, required: true },
  eventPayload: { type: Schema.Types.Mixed, required: true },
  bridgeEventCreatedAt: { type: Date, required: true },
  replayedAt: { type: Date, required: true, default: Date.now },
  operator: { type: String, required: true },
  timeWindowStart: { type: Date, required: true },
  timeWindowEnd: { type: Date, required: true },
  httpStatus: { type: Number, required: true },
  httpResponse: { type: Schema.Types.Mixed, required: true },
  dryRun: { type: Boolean, required: true, default: false },
})

BridgeReplaySchema.index({ eventId: 1 })
BridgeReplaySchema.index({ replayedAt: -1 })
BridgeReplaySchema.index({ eventType: 1, replayedAt: -1 })

export const BridgeReplay = mongoose.model("BridgeReplay", BridgeReplaySchema)

// The four Grid collections are left out of the boot-time syncIndexes and are never
// auto-created (`autoCreate: false`): `ensureGridIndexes()` below builds their indexes on the
// first Grid write, and every Grid flow refuses before any write while `grid.enabled` is
// false. So an environment with the switch off (PROD) gets no Grid collection or index.
const GRID_SCHEMA_OPTIONS = { autoCreate: false, autoIndex: false } as const

const GridCardholderSchema = new Schema<IGridCardholderRecord>(
  {
    accountId: { type: String, required: true, unique: true },
    customerId: { type: String, required: true, unique: true },
    internalAccountId: { type: String, required: false },
    kycStatus: { type: String, required: true },
    consents: [
      {
        _id: false,
        type: { type: String, required: true },
        termsVersion: { type: String, required: true },
        acceptedAt: { type: Date, required: true },
        ipAddress: { type: String, required: true },
        method: { type: String, required: true },
      },
    ],
    createdAt: { type: Date, default: Date.now },
    updatedAt: { type: Date, default: Date.now },
  },
  GRID_SCHEMA_OPTIONS,
)

const GridCardSchema = new Schema<IGridCardRecord>(
  {
    cardId: { type: String, unique: true, sparse: true },
    accountId: { type: String, required: true },
    status: { type: String, required: true },
    live: { type: Boolean, required: true },
    last4: { type: String },
    expMonth: { type: Number },
    expYear: { type: Number },
    issueKey: { type: String, required: true, unique: true },
    gridUpdatedAt: { type: Date },
    createdAt: { type: Date, default: Date.now },
  },
  GRID_SCHEMA_OPTIONS,
)

// At most one live card per account. Rows are never deleted; a closed row keeps its
// issueKey, so a reused key still collides on the unique issueKey index. Named, and the only
// index on { accountId: 1 }: a second one (a path-level `index: true`) would take the same
// default name `accountId_1` with other options, and createIndex refuses that, which fails
// index creation for the whole model.
GridCardSchema.index(
  { accountId: 1 },
  {
    name: "accountId_live_unique",
    unique: true,
    partialFilterExpression: { live: true },
  },
)

const GRID_WEBHOOK_EVENT_TTL_SECONDS = 30 * 24 * 60 * 60

const GridWebhookEventSchema = new Schema<IGridWebhookEventRecord>(
  {
    eventId: { type: String, required: true, unique: true },
    type: { type: String, required: true },
    state: { type: String, enum: ["processing", "done"], required: true },
    claimedAt: { type: Date, required: true },
    receivedAt: { type: Date, default: Date.now },
  },
  GRID_SCHEMA_OPTIONS,
)

GridWebhookEventSchema.index(
  { receivedAt: 1 },
  { expireAfterSeconds: GRID_WEBHOOK_EVENT_TTL_SECONDS },
)

const GRID_CARD_LOAD_STATES = [
  "PENDING_DEBIT",
  "DEBITED",
  "CREDITING",
  "CREDITED",
  "REFUNDING",
  "REFUNDED",
  "FAILED",
  "NEEDS_REVIEW",
] as const

const GRID_CARD_LOAD_PAY_OUTCOMES = ["succeeded", "failed", "unknown"] as const

const GridCardLoadSchema = new Schema<IGridCardLoadRecord>(
  {
    loadId: { type: String, required: true },
    accountId: { type: String, required: true },
    clientKey: { type: String, required: true },
    amountCents: { type: Number, required: true },
    currency: { type: String, enum: ["USD", "USDT"], required: true },
    route: { type: String, enum: ["usdt", "legacy_usd"], required: true },
    userWalletId: { type: String },
    flashWalletId: { type: String },
    cardId: { type: String },
    dollarAccountId: { type: String },
    rail: { type: String },
    state: { type: String, enum: [...GRID_CARD_LOAD_STATES], required: true },
    open: { type: Boolean, required: true },
    version: { type: Number, default: 0 },
    leaseUntil: { type: Date },
    reviewFrom: { type: String, enum: [...GRID_CARD_LOAD_STATES] },
    reviewReason: { type: String },
    failureCode: { type: String },
    debit: {
      paymentHash: { type: String },
      expiresAt: { type: Date },
      payAttemptedAt: { type: Date },
      payOutcome: { type: String, enum: [...GRID_CARD_LOAD_PAY_OUTCOMES] },
      transactionId: { type: String },
      at: { type: Date },
    },
    credit: {
      key: { type: String },
      attempts: { type: Number },
      firstAttemptAt: { type: Date },
      lastAttemptAt: { type: Date },
      reference: { type: String },
      code: { type: String },
    },
    refund: {
      invoices: [
        {
          _id: false,
          paymentHash: { type: String },
          expiresAt: { type: Date },
          payAttemptedAt: { type: Date },
          payOutcome: { type: String, enum: [...GRID_CARD_LOAD_PAY_OUTCOMES] },
        },
      ],
      transactionId: { type: String },
      at: { type: Date },
    },
    lateOutcomes: [
      {
        _id: false,
        step: { type: String },
        outcome: { type: String },
        fromState: { type: String, enum: [...GRID_CARD_LOAD_STATES] },
        paymentHash: { type: String },
        transactionId: { type: String },
        reference: { type: String },
        at: { type: Date },
      },
    ],
  },
  { ...GRID_SCHEMA_OPTIONS, timestamps: true },
)

GridCardLoadSchema.index({ loadId: 1 }, { unique: true, name: "loadId_unique" })
GridCardLoadSchema.index(
  { accountId: 1, clientKey: 1 },
  { unique: true, name: "accountId_clientKey_unique" },
)
// At most one open load per account. Rows are never deleted; the second index on
// `accountId` is safe because it is compound and the partial one is named.
GridCardLoadSchema.index(
  { accountId: 1 },
  {
    name: "accountId_open_unique",
    unique: true,
    partialFilterExpression: { open: true },
  },
)
GridCardLoadSchema.index({ open: 1, updatedAt: 1 }, { name: "open_updatedAt" })
GridCardLoadSchema.index({ accountId: 1, createdAt: -1 }, { name: "accountId_createdAt" })
GridCardLoadSchema.index(
  { "debit.transactionId": 1 },
  { sparse: true, name: "debitTransactionId_sparse" },
)

export const BridgeVirtualAccount = mongoose.model<IBridgeVirtualAccountRecord>(
  "BridgeVirtualAccount",
  BridgeVirtualAccountSchema,
)

export const BridgeExternalAccount = mongoose.model<IBridgeExternalAccountRecord>(
  "BridgeExternalAccount",
  BridgeExternalAccountSchema,
)

export const BridgeWithdrawal = mongoose.model<IBridgeWithdrawalRecord>(
  "BridgeWithdrawal",
  BridgeWithdrawalSchema,
)

export const GridCardholder = mongoose.model<IGridCardholderRecord>(
  "GridCardholder",
  GridCardholderSchema,
)

export const GridCard = mongoose.model<IGridCardRecord>("GridCard", GridCardSchema)

export const GridWebhookEvent = mongoose.model<IGridWebhookEventRecord>(
  "GridWebhookEvent",
  GridWebhookEventSchema,
)

export const GridCardLoad = mongoose.model<IGridCardLoadRecord>(
  "GridCardLoad",
  GridCardLoadSchema,
)

// Skipped by setupMongoConnection's boot-time syncIndexes (src/services/mongodb/index.ts).
export const GRID_MODEL_NAMES: ReadonlySet<string> = new Set([
  "GridCardholder",
  "GridCard",
  "GridWebhookEvent",
  "GridCardLoad",
])

let gridIndexesReady: Promise<unknown> | undefined

// Creates the Grid indexes once per process, before the first Grid write. The one-card,
// one-cardholder and event dedupe rules rest on these unique indexes. A failure is not
// cached, so the next write tries again; the write itself fails until it succeeds.
export const ensureGridIndexes = (): Promise<unknown> =>
  (gridIndexesReady ??= Promise.all([
    GridCardholder.createIndexes(),
    GridCard.createIndexes(),
    GridWebhookEvent.createIndexes(),
    GridCardLoad.createIndexes(),
  ]).catch((error) => {
    gridIndexesReady = undefined
    throw error
  }))
