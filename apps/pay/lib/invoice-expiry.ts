import { bech32 } from "bech32"

// BOLT11: an invoice without an expiry field is valid for one hour.
const DEFAULT_EXPIRY_SECONDS = 3600
const TIMESTAMP_WORDS = 7
const SIGNATURE_WORDS = 104
const EXPIRY_TAG = 6

const wordsToNumber = (words: number[]) => words.reduce((acc, w) => acc * 32 + w, 0)

/**
 * How long a BOLT11 payment request stays payable after it was created, in
 * seconds, read from the invoice itself. The API does not return the expiry,
 * and it differs by wallet (about a minute for most Flash invoices).
 * Returns undefined if the string cannot be read as an invoice.
 */
export const invoiceLifetimeSeconds = (paymentRequest: string): number | undefined => {
  try {
    const { words } = bech32.decode(paymentRequest, Number.MAX_SAFE_INTEGER)
    if (words.length < TIMESTAMP_WORDS + SIGNATURE_WORDS) return undefined

    const end = words.length - SIGNATURE_WORDS
    let expiry = DEFAULT_EXPIRY_SECONDS

    let i = TIMESTAMP_WORDS
    while (i + 3 <= end) {
      const tag = words[i]
      const length = words[i + 1] * 32 + words[i + 2]
      const data = words.slice(i + 3, i + 3 + length)
      if (i + 3 + length > end) return undefined
      // More than 10 words would not fit a JS safe integer; no real invoice has it.
      if (tag === EXPIRY_TAG && length <= 10) expiry = wordsToNumber(data)
      i += 3 + length
    }

    return expiry
  } catch {
    return undefined
  }
}
