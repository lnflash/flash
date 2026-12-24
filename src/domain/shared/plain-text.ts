// Text a customer types and staff later open in the ERPNext desk, or that ends
// up in an email ERPNext renders. It is checked before it leaves for ERPNext.

// Angle brackets make HTML; the doubled braces make a Jinja template. No name,
// address or bank detail needs them.
const MARKUP_REGEX = /[<>]|\{\{|\{%|\{#/

// Narrower: only what someone writes on purpose. "Tom <tom@example.com>" is a
// paste mistake and must not match, because a match counts towards a lock.
const PLANTED_CODE_REGEX =
  /<\s*\/?\s*(script|img|svg|iframe|object|embed|link|meta|style|form|input|body|video|audio|details|base|math)\b|\{\{|\{%/i

export const hasMarkup = (text: string | null | undefined): boolean =>
  MARKUP_REGEX.test(text ?? "")

export const isPlantedCode = (text: string | null | undefined): boolean =>
  PLANTED_CODE_REGEX.test(text ?? "")
