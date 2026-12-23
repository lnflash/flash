import { ValidationError } from "./errors"
import { WalletCurrency } from "./primitives"

export const UuidRegex =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

// The all-zero ("nil") UUID, with or without hyphens. Flash never mints an id
// like it and no record carries one, so a request that names it was written
// by hand. Used by the abuse auto-lock (docs/abuse-auto-lock.md).
const NilUuidRegex = /^0{8}-?0{4}-?0{4}-?0{4}-?0{12}$/

export const isNilUuid = (value: unknown): boolean =>
  typeof value === "string" && NilUuidRegex.test(value.trim())

// A UUID nobody was given: the nil UUID, or one whose first eight digits are all
// the same (00000000-0000-4000-8000-000000000001, seen in an attack on
// 2026-12-23). A random UUID starts that way about once in 270 million, so use
// this only to count a strike on a call that was already refused, never to
// refuse one.
const RepeatedLeadUuidRegex =
  /^([0-9a-f])\1{7}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i

export const isMadeUpUuid = (value: unknown): boolean =>
  typeof value === "string" && RepeatedLeadUuidRegex.test(value.trim())

// True when `value` cannot be a Flash-minted UUID: not a string, the nil UUID,
// or anything that fails `UuidRegex`. Only for ids Flash itself mints as UUIDs
// (wallet ids, cash-out offer ids).
export const isNilOrMalformedUuid = (value: unknown): boolean =>
  typeof value !== "string" || isNilUuid(value) || !UuidRegex.test(value)

// Note: do not export. This symbol should only be used to create Validated<T> in this module
const validatedSymbol = Symbol("validated")

export type Validated<T> = T & { [validatedSymbol]: true }

export const isValidated = <T>(
  value: T | Validated<T> | ValidationError[],
): value is Validated<T> => {
  return (
    !Array.isArray(value) &&
    typeof value === "object" &&
    value !== null &&
    validatedSymbol in value
  )
}

export type ValidationFn<T> = (inputs: T) => Promise<true | ValidationError>

export const validator =
  <T>(validators: ValidationFn<T>[]) =>
  async (inputs: T): Promise<Validated<T> | ValidationError[]> => {
    const results = await Promise.all(validators.map((v) => v(inputs)))
    const errs = results.filter((r): r is ValidationError => r !== true)
    if (errs.length > 0) return errs
    else return { ...inputs, [validatedSymbol]: true } as Validated<T>
  }

const checkWalletCurrency =
  (currency: WalletCurrency) => async (o: { wallet: Wallet }) => {
    if (o.wallet.currency === currency) {
      return true
    }
    return new ValidationError(`Expected ${currency}, got ${o.wallet.currency}`)
  }

export const isBtcWallet = checkWalletCurrency(WalletCurrency.Btc)
export const isUsdWallet = checkWalletCurrency(WalletCurrency.Usd)
