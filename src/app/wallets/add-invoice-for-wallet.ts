import { AccountValidator } from "@domain/accounts"
import { toSats } from "@domain/bitcoin"
import { checkedToWalletId } from "@domain/wallets"
import { RateLimitConfig } from "@domain/rate-limit"
import { checkedToMinutes } from "@domain/primitives"
import { UnsupportedCurrencyError } from "@domain/errors"
import { InvalidUsdPaymentAmountError } from "@domain/shared"
import { RateLimiterExceededError } from "@domain/rate-limit/errors"
import {
  DEFAULT_EXPIRATIONS,
  ibexReceiveDefaultExpirationMinutes,
} from "@domain/bitcoin/lightning/invoice-expiration"
import { WalletInvoiceBuilder } from "@domain/wallet-invoices/wallet-invoice-builder"

import { LndService } from "@services/lnd"
import { consumeLimiter } from "@services/rate-limit"
import { DealerPriceService } from "@services/dealer-price"
import {
  AccountsRepository,
  WalletInvoicesRepository,
  WalletsRepository,
} from "@services/mongoose"

import Ibex from "@services/ibex/client"
import { IbexError, UnexpectedIbexResponse } from "@services/ibex/errors"
import { decodeInvoice } from "@domain/bitcoin/lightning/ln-invoice"

import { AddInvoiceResponse201 } from "ibex-client"

import { receiveAccountFor } from "@app/payment-splits/receive-account"

import { usdWalletAmountFromInput } from "./usd-wallet-amount"

import { validateIsBtcWallet, validateIsUsdWallet } from "./validate"

const defaultBtcExpiration = DEFAULT_EXPIRATIONS["BTC"].delayMinutes
const defaultUsdExpiration = DEFAULT_EXPIRATIONS["USD"].delayMinutes

const addInvoiceForSelf = async ({
  walletId,
  amount,
  memo = "",
  expiresIn,
}: AddInvoiceForSelfArgs): Promise<LnInvoice | ApplicationError> => {
  const wallet = await WalletsRepository().findById(walletId)
  if (wallet instanceof Error) return wallet

  const account = await AccountsRepository().findById(wallet.accountId)
  if (account instanceof Error) return account

  const accountValidator = AccountValidator(account).isActive()
  if (accountValidator instanceof Error) return accountValidator

  const limitOk = await checkSelfWalletIdRateLimits(wallet.accountId)
  if (limitOk instanceof Error) return limitOk

  // After the rate limit, so that a refusal costs the caller a point too.
  if (Number(amount ?? 0) < 0) return new InvalidUsdPaymentAmountError()

  const checkedAmount = amount
    ? usdWalletAmountFromInput(amount.toString(), wallet.currency)
    : undefined
  if (checkedAmount instanceof Error) return checkedAmount
  // ENG-717: an external payer's invoice mints on the wallet's shadow receive
  // account when the wallet has enabled split rules; receives then settle
  // there and fan out. receiveAccountFor fails safe to the wallet's own id.
  const mintAccountId = await receiveAccountFor(walletId)
  const resp = await Ibex.addInvoice({
    amount: checkedAmount,
    accountId: mintAccountId,
    memo,
    expiration: (expiresIn * 60) as Seconds,
  })
  if (resp instanceof IbexError) return resp
  return toDomainInvoice(resp)
}

// Flash fork: BTC invoices are not supported, but the legacy Galoy tests still
// reference this API. Keep the export typed so the test suite can typecheck.
export const addInvoiceForSelfForBtcWallet = async (
  args: AddInvoiceForSelfForBtcWalletArgs,
): Promise<LnInvoice | ApplicationError> => {
  return new UnsupportedCurrencyError(
    `BTC invoices are not supported for wallet ${args.walletId}`,
  )
}

export const addInvoiceForSelfForUsdWallet = async (
  args: AddInvoiceForSelfForUsdWalletArgs,
): Promise<LnInvoice | ApplicationError> => {
  const walletId = checkedToWalletId(args.walletId)
  if (walletId instanceof Error) return walletId

  const expiresIn = checkedToMinutes(
    args.expiresIn || ibexReceiveDefaultExpirationMinutes,
  )
  if (expiresIn instanceof Error) return expiresIn

  const validated = await validateIsUsdWallet(walletId, { includeUsdt: true })
  if (validated instanceof Error) return validated
  return addInvoiceForSelf({ ...args, walletId, expiresIn })
}

export const addInvoiceNoAmountForSelf = async ({
  walletId,
  memo = "",
  expiresIn,
}: AddInvoiceNoAmountForSelfArgs): Promise<LnInvoice | ApplicationError> => {
  const walletIdChecked = checkedToWalletId(walletId)
  if (walletIdChecked instanceof Error) return walletIdChecked

  let defaultExpiresIn = defaultBtcExpiration
  const validated = await validateIsBtcWallet(walletIdChecked)
  if (validated instanceof Error) {
    defaultExpiresIn = defaultUsdExpiration
  }

  const expiresInChecked = checkedToMinutes(expiresIn || defaultExpiresIn)
  if (expiresInChecked instanceof Error) return expiresInChecked

  return addInvoice({
    walletId: walletIdChecked,
    limitCheckFn: checkSelfWalletIdRateLimits,
    buildWIBWithAmountFn: ({
      walletInvoiceBuilder,
      recipientWalletDescriptor,
    }: BuildWIBWithAmountFnArgs) =>
      walletInvoiceBuilder
        .withDescription({ description: memo })
        .generatedForSelf()
        .withRecipientWallet(recipientWalletDescriptor)
        .withExpiration(expiresInChecked)
        .withoutAmount(),
  })
}

const addInvoiceForRecipient = async ({
  recipientWalletId,
  amount,
  memo = "",
  expiresIn,
}: AddInvoiceForRecipientArgs): Promise<LnInvoice | ApplicationError> => {
  const wallet = await WalletsRepository().findById(recipientWalletId)
  if (wallet instanceof Error) return wallet

  const account = await AccountsRepository().findById(wallet.accountId)
  if (account instanceof Error) return account

  const accountValidator = AccountValidator(account).isActive()
  if (accountValidator instanceof Error) return accountValidator

  const limitOk = await checkRecipientWalletIdRateLimits(wallet.accountId)
  if (limitOk instanceof Error) return limitOk

  if (Number(amount) < 0) return new InvalidUsdPaymentAmountError()

  const checkedAmount = usdWalletAmountFromInput(amount.toString(), wallet.currency)
  if (checkedAmount instanceof Error) return checkedAmount
  // ENG-717: same shadow routing as the self path — an invoice created on
  // behalf of a split-enabled recipient is external from the recipient's
  // point of view and must settle on the shadow.
  const mintAccountId = await receiveAccountFor(recipientWalletId)
  const resp = await Ibex.addInvoice({
    amount: checkedAmount,
    accountId: mintAccountId,
    memo,
    expiration: expiresIn ? ((expiresIn * 60) as Seconds) : undefined,
  })
  if (resp instanceof IbexError) return resp

  return toDomainInvoice(resp)
}

export const addInvoiceForRecipientForBtcWallet = async (
  args: AddInvoiceForRecipientForBtcWalletArgs,
): Promise<LnInvoice | ApplicationError> => {
  return new UnsupportedCurrencyError(
    `BTC invoices are not supported for wallet ${args.recipientWalletId}`,
  )
}

export const addInvoiceForRecipientForUsdWallet = async (
  args: AddInvoiceForRecipientForUsdWalletArgs,
): Promise<LnInvoice | ApplicationError> => {
  const recipientWalletId = checkedToWalletId(args.recipientWalletId)
  if (recipientWalletId instanceof Error) return recipientWalletId

  const expiresIn = checkedToMinutes(
    args.expiresIn || ibexReceiveDefaultExpirationMinutes,
  )
  if (expiresIn instanceof Error) return expiresIn

  const validated = await validateIsUsdWallet(recipientWalletId, { includeUsdt: true })
  if (validated instanceof Error) return validated

  return addInvoiceForRecipient({ ...args, recipientWalletId, expiresIn })
}

export const addInvoiceNoAmountForRecipient = async ({
  recipientWalletId,
  memo = "",
  expiresIn,
}: AddInvoiceNoAmountForRecipientArgs): Promise<LnInvoice | ApplicationError> => {
  const walletId = checkedToWalletId(recipientWalletId)
  if (walletId instanceof Error) return walletId

  let defaultExpiresIn = defaultBtcExpiration
  const validated = await validateIsBtcWallet(walletId)
  if (validated instanceof Error) {
    defaultExpiresIn = defaultUsdExpiration
  }

  const expiresInChecked = checkedToMinutes(expiresIn || defaultExpiresIn)
  if (expiresInChecked instanceof Error) return expiresInChecked

  return addInvoice({
    walletId,
    limitCheckFn: checkRecipientWalletIdRateLimits,
    buildWIBWithAmountFn: ({
      walletInvoiceBuilder,
      recipientWalletDescriptor,
    }: BuildWIBWithAmountFnArgs) =>
      walletInvoiceBuilder
        .withDescription({ description: memo })
        .generatedForRecipient()
        .withRecipientWallet(recipientWalletDescriptor)
        .withExpiration(expiresInChecked)
        .withoutAmount(),
  })
}

const addInvoice = async ({
  walletId,
  limitCheckFn,
  buildWIBWithAmountFn,
}: AddInvoiceArgs): Promise<LnInvoice | ApplicationError> => {
  const wallet = await WalletsRepository().findById(walletId)
  if (wallet instanceof Error) return wallet
  const account = await AccountsRepository().findById(wallet.accountId)
  if (account instanceof Error) return account

  const accountValidator = AccountValidator(account).isActive()
  if (accountValidator instanceof Error) return accountValidator

  const limitOk = await limitCheckFn(wallet.accountId)
  if (limitOk instanceof Error) return limitOk

  const lndService = LndService()
  if (lndService instanceof Error) return lndService

  const dealer = DealerPriceService()
  const walletInvoiceBuilder = WalletInvoiceBuilder({
    dealerBtcFromUsd: dealer.getSatsFromCentsForFutureBuy,
    lnRegisterInvoice: (args) =>
      lndService.registerInvoice({ ...args, sats: toSats(args.btcPaymentAmount.amount) }),
  })
  if (walletInvoiceBuilder instanceof Error) return walletInvoiceBuilder

  const walletIBWithAmount = await buildWIBWithAmountFn({
    walletInvoiceBuilder,
    recipientWalletDescriptor: wallet,
  })
  if (walletIBWithAmount instanceof Error) return walletIBWithAmount

  const invoice = await walletIBWithAmount.registerInvoice()
  if (invoice instanceof Error) return invoice
  const { walletInvoice, lnInvoice } = invoice

  const persistedInvoice = await WalletInvoicesRepository().persistNew(walletInvoice)
  if (persistedInvoice instanceof Error) return persistedInvoice

  return lnInvoice
}

const checkSelfWalletIdRateLimits = async (
  accountId: AccountId,
): Promise<true | RateLimiterExceededError> =>
  consumeLimiter({
    rateLimitConfig: RateLimitConfig.invoiceCreate,
    keyToConsume: accountId,
  })

const checkRecipientWalletIdRateLimits = async (
  accountId: AccountId,
): Promise<true | RateLimiterExceededError> =>
  consumeLimiter({
    rateLimitConfig: RateLimitConfig.invoiceCreateForRecipient,
    keyToConsume: accountId,
  })

// Takes a successful Ibex Response and returns a domain 'LnInvoice' or error
const toDomainInvoice = (ibex: AddInvoiceResponse201): LnInvoice | ApplicationError => {
  const invoiceString: string | undefined = ibex.invoice?.bolt11
  if (!invoiceString) return new UnexpectedIbexResponse("Could not find invoice.")

  const decodedInvoice = decodeInvoice(invoiceString)
  if (decodedInvoice instanceof Error) return decodedInvoice

  return {
    destination: decodedInvoice.destination,
    paymentHash: decodedInvoice.paymentHash,
    paymentRequest: decodedInvoice.paymentRequest,
    paymentSecret: decodedInvoice.paymentSecret,
    milliSatsAmount: decodedInvoice.milliSatsAmount,
    description: decodedInvoice.description,
    cltvDelta: decodedInvoice.cltvDelta,
    // The amount comes from the BOLT11 IBEX returned. It used to be hardcoded to
    // null, so every amount invoice answered `satoshis: null` to API clients.
    amount: decodedInvoice.amount,
    paymentAmount: decodedInvoice.paymentAmount,
    routeHints: decodedInvoice.routeHints,
    features: decodedInvoice.features,
    expiresAt: decodedInvoice.expiresAt,
    isExpired: decodedInvoice.isExpired,
  }
}
