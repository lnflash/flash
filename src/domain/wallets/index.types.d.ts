type PaymentInitiationMethod =
  (typeof import("./tx-methods").PaymentInitiationMethod)[keyof typeof import("./tx-methods").PaymentInitiationMethod]
type OnChainNetwork =
  (typeof import("./tx-methods").OnChainNetwork)[keyof typeof import("./tx-methods").OnChainNetwork]
type SettlementMethod =
  (typeof import("./tx-methods").SettlementMethod)[keyof typeof import("./tx-methods").SettlementMethod]
type TxStatus =
  (typeof import("./tx-status").TxStatus)[keyof typeof import("./tx-status").TxStatus]
type WalletType =
  (typeof import("./primitives").WalletType)[keyof typeof import("./primitives").WalletType]

type InitiationViaIntraledger = {
  readonly type: "intraledger"
  readonly counterPartyWalletId: WalletId | undefined
  readonly counterPartyUsername: Username | undefined
}

type InitiationViaLn = {
  readonly type: "lightning"
  readonly paymentHash: PaymentHash
  readonly pubkey: Pubkey
}

type InitiationViaOnChain = {
  readonly type: "onchain"
  readonly address: OnChainAddress
  readonly network: OnChainNetwork
}

// FIXME: create a migration to add OnChainAddress associated with old transaction to remove this legacy type
type InitiationViaOnChainLegacy = {
  readonly type: "onchain"
  readonly address?: OnChainAddress
  readonly network?: OnChainNetwork
}

type SettlementViaIntraledger = {
  readonly type: "intraledger"
  readonly counterPartyWalletId: WalletId | undefined
  readonly counterPartyUsername: Username | null
}

type SettlementViaLn = {
  readonly type: "lightning"
  readonly revealedPreImage: undefined // is added by dataloader in resolver
  // Server-only handle for resolving flashCounterpartyUsername. Set only on
  // rows read from IBEX for a wallet; never exposed over GraphQL directly.
  readonly flashCounterpartyLookup?: FlashCounterpartyLookup
}

type FlashCounterpartyLookup = {
  readonly walletId: WalletId
  readonly ibexTransactionId: string
  readonly direction: "receive" | "send"
  readonly createdAt: Date
  readonly currencyId: number
}

type SettlementViaOnChainIncoming = {
  readonly type: "onchain"
  transactionHash: OnChainTxHash
  vout?: OnChainTxVout
}

type SettlementViaOnChainOutgoing = {
  readonly type: "onchain"
  transactionHash?: OnChainTxHash
  vout?: OnChainTxVout
}

type SettlementViaOnChain = SettlementViaOnChainIncoming | SettlementViaOnChainOutgoing

type PartialBaseWalletTransaction = {
  readonly walletId: WalletId | undefined
  readonly settlementAmount: PaymentAmount<WalletCurrency>
  readonly settlementFee: PaymentAmount<WalletCurrency>
  readonly settlementCurrency: WalletCurrency
  readonly settlementDisplayAmount: DisplayAmount<DisplayCurrency>
  readonly settlementDisplayFee: DisplayAmount<DisplayCurrency>
  readonly settlementDisplayPrice: WalletMinorUnitDisplayPrice<
    WalletCurrency,
    DisplayCurrency
  >
  readonly createdAt: Date
}

type BaseWalletTransaction = {
  readonly walletId: WalletId | undefined
  readonly settlementAmount: Satoshis | UsdCents | UsdtCents
  readonly settlementFee: Satoshis | UsdCents | UsdtCents
  readonly settlementCurrency: WalletCurrency

  readonly settlementDisplayAmount: DisplayCurrencyMajorAmount
  readonly settlementDisplayFee: DisplayCurrencyMajorAmount
  readonly settlementDisplayPrice: WalletMinorUnitDisplayPrice<
    WalletCurrency,
    DisplayCurrency
  >
  // readonly [x: string]: unknown;

  readonly createdAt: Date

  readonly id: string // LedgerTransactionId
  readonly status: TxStatus
  readonly memo: string | null
}

type IntraLedgerTransaction = BaseWalletTransaction & {
  readonly initiationVia: InitiationViaIntraledger
  readonly settlementVia: SettlementViaIntraledger
}

type WalletOnChainIntraledgerTransaction = BaseWalletTransaction & {
  readonly initiationVia: InitiationViaOnChain
  readonly settlementVia: SettlementViaIntraledger
}

type WalletOnChainPendingTransaction = PartialBaseWalletTransaction & {
  readonly initiationVia: InitiationViaOnChain
  readonly settlementVia: SettlementViaOnChainIncoming
}

type WalletOnChainSettledTransaction = BaseWalletTransaction & {
  readonly initiationVia: InitiationViaOnChain
  readonly settlementVia: SettlementViaOnChainIncoming
}

type WalletLegacyOnChainIntraledgerTransaction = BaseWalletTransaction & {
  readonly initiationVia: InitiationViaOnChainLegacy
  readonly settlementVia: SettlementViaIntraledger
}

type WalletLegacyOnChainSettledTransaction = BaseWalletTransaction & {
  readonly initiationVia: InitiationViaOnChainLegacy
  readonly settlementVia: SettlementViaOnChain
}

type WalletLnIntraledgerTransaction = BaseWalletTransaction & {
  readonly initiationVia: InitiationViaLn
  readonly settlementVia: SettlementViaIntraledger
}

type WalletLnSettledTransaction = BaseWalletTransaction & {
  readonly initiationVia: InitiationViaLn
  readonly settlementVia: SettlementViaLn
}

type WalletOnChainTransaction =
  | WalletOnChainIntraledgerTransaction
  | WalletOnChainSettledTransaction
  | WalletLegacyOnChainIntraledgerTransaction
  | WalletLegacyOnChainSettledTransaction

type WalletLnTransaction = WalletLnIntraledgerTransaction | WalletLnSettledTransaction

type WalletTransaction =
  | IntraLedgerTransaction
  | WalletOnChainTransaction
  | WalletLnTransaction

type IbexTransaction =
  | IntraLedgerTransaction
  | WalletOnChainTransaction
  | WalletLnTransaction

type MemoSharingConfig = {
  memoSharingCentsThreshold: UsdCents
  memoSharingSatsThreshold: Satoshis
  authorizedMemos: string[]
}

type ConfirmedTransactionHistory = {
  readonly transactions: WalletTransaction[]
}

type WalletTransactionHistoryWithPending = {
  readonly transactions: WalletTransaction[]
}

type NewWalletInfo = {
  readonly accountId: AccountId
  readonly type: WalletType
  readonly currency: WalletCurrency
}

type Wallet = NewWalletInfo & {
  readonly id: WalletId
  readonly onChainAddressIdentifiers: OnChainAddressIdentifier[]
  onChainAddresses(): OnChainAddress[]
  readonly lnurlp: Lnurl
}

interface IWalletsRepository {
  persistNew({
    accountId,
    type,
    currency,
  }: NewWalletInfo): Promise<Wallet | ApplicationError>
  findById(walletId: WalletId): Promise<Wallet | RepositoryError>

  listByAccountId(accountId: AccountId): Promise<Wallet[] | RepositoryError>

  findByAddress(address: OnChainAddress): Promise<Wallet | RepositoryError>
  listByAddresses(addresses: OnChainAddress[]): Promise<Wallet[] | RepositoryError>
  listByWalletCurrency(
    walletCurrency: WalletCurrency,
  ): Promise<Wallet[] | RepositoryError>

  upsertExternal({
    accountId,
    currency,
    lnurlp,
  }: {
    accountId: AccountId
    currency?: WalletCurrency
    lnurlp: Lnurl
  }): Promise<Wallet | RepositoryError>

  findExternalByAccountId(accountId: AccountId): Promise<Wallet | RepositoryError>
}

type OnChainDepositFeeArgs = {
  amount: BtcPaymentAmount
  minBankFee: BtcPaymentAmount
  minBankFeeThreshold: BtcPaymentAmount
  ratio: DepositFeeRatioAsBasisPoints
}

type DepositFeeCalculator = {
  onChainDepositFee(args: OnChainDepositFeeArgs): BtcPaymentAmount | ValidationError
  lnDepositFee(): BtcPaymentAmount
}

type OnchainWithdrawalConfig = {
  thresholdImbalance: BtcPaymentAmount
  feeRatioAsBasisPoints: bigint
}

type OnChainWithdrawalFeeArgs = {
  minerFee: BtcPaymentAmount
  minBankFee: BtcPaymentAmount
  imbalance: BtcPaymentAmount
  amount: BtcPaymentAmount
}

type WithdrawalFeePriceMethod =
  (typeof import("./index").WithdrawalFeePriceMethod)[keyof typeof import("./index").WithdrawalFeePriceMethod]

type OnChainFeeCalculator = {
  withdrawalFee(args: OnChainWithdrawalFeeArgs): {
    totalFee: BtcPaymentAmount
    bankFee: BtcPaymentAmount
  }
  intraLedgerFees(): PaymentAmountInAllCurrencies
}

type PaymentInputValidatorConfig = (
  walletId: WalletId,
) => Promise<Wallet | RepositoryError>

type PaymentInputValidator = {
  validatePaymentInput: <T extends undefined | string>(
    args: ValidatePaymentInputArgs<T>,
  ) => Promise<ValidatePaymentInputRet<T> | ValidationError | RepositoryError>
}
