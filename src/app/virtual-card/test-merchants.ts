// The sandbox test purchase merchants. The descriptor always comes from this table, never from
// the user. Each base is at most 22 characters, so a 3-character test suffix stays within the
// provider's 25.
export const TEST_MERCHANTS = {
  COFFEE: { descriptor: "Blue Mountain Coffee", mcc: "5814" },
  GROCERIES: { descriptor: "Island Grocer", mcc: "5411" },
  TAXI: { descriptor: "Kingston Taxi", mcc: "4121" },
} as const

export type VirtualCardTestMerchant = keyof typeof TEST_MERCHANTS

// The sandbox drives an authorization's outcome by the last three characters of
// merchant.descriptor. Its suffix table: "003: Declined, cardDeclinedReason: CARD_NOT_ACTIVE.
// Use against a FROZEN card". The sandbox itself approves a frozen card with a plain
// descriptor, so a purchase on a FROZEN card always carries this suffix.
export const FROZEN_DECLINE_SUFFIX = "003"

const TEST_SUFFIXES = ["002", "003", "005", "006"]

// The provider returns the descriptor as sent, suffix included. Every merchant name shown (the
// purchase list and the push) goes through here.
export const displayMerchant = (descriptor: string): string => {
  for (const suffix of TEST_SUFFIXES) {
    if (descriptor.length > suffix.length && descriptor.endsWith(suffix)) {
      return descriptor.slice(0, -suffix.length)
    }
  }
  return descriptor
}
