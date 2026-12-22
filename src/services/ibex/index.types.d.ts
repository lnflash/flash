type IbexCurrencyId = number & { readonly brand: unique symbol }

interface IbexCurrency {
  readonly amount: number
  readonly currencyId: IbexCurrencyId
}

interface IbexAccount {
  readonly currencyId: IbexCurrencyId
  asIbexAmount(): number
  // static fromIbexAmount(amount: string): this
}

type IbexAccountId = WalletId
// A wallet whose spending was authorized. Made only by `authorizeWalletSpend`
// (@app/wallets/authorize-wallet-spend); never cast to it anywhere else.
type SpendableWalletId = WalletId & { readonly spendable: unique symbol }

// type IbexInvoiceArgs = {
//   accountId: IbexAccountId,
//   amount?: IbexAmount
//   memo: string
//   expiration?: Seconds
// };
type AccountArgs = { name: string; currency: WalletCurrency }
type IbexTransactionId = string & { readonly brand: unique symbol }

type PayLnurlArgs = {
  accountId: SpendableWalletId
  amountMsat: MilliSatoshis
  params: string // what is this?
}

// Flash types
// type FeeEstimation<T extends IbexCurrency>= GetFeeEstimateArgs<T> & {
//   fee: T,
// }
type Bolt11 = string & { readonly brand: unique symbol }
