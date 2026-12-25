// Text a customer types and staff later open in the ERPNext desk, or that ends
// up in an email ERPNext renders. It is checked before it leaves for ERPNext.

// Angle brackets make HTML; the doubled braces make a Jinja template. No name,
// address or bank detail needs them.
const MARKUP_REGEX = /[<>]|\{\{|\{%|\{#/

// Code that needs no angle bracket: an event handler that breaks out of the
// attribute it is shown in (`x" onerror=...`), and a script address used as a
// link. Nobody's name, address or bank has either (Ontario is no handler).
const SCRIPT_REGEX =
  /\bon(?!tario\b)[a-z]{3,}\s*=|\b(java|vb)script\s*:|\bdata\s*:\s*text\/html/i

// Loads a picture from the writer's server, which tells them who opened the
// text. Refused but not struck: someone may describe a shop as "style = modern".
const STYLE_REGEX = /\bstyle\s*=/i

// Narrower: only what someone writes on purpose. "Tom <tom@example.com>" is a
// paste mistake and must not match, because a match counts towards a lock.
const PLANTED_CODE_REGEX =
  /<\s*\/?\s*(script|img|svg|iframe|object|embed|link|meta|style|form|input|body|video|audio|details|base|math)\b|\{\{|\{%/i

export const hasMarkup = (text: string | null | undefined): boolean =>
  [MARKUP_REGEX, SCRIPT_REGEX, STYLE_REGEX].some((regex) => regex.test(text ?? ""))

export const isPlantedCode = (text: string | null | undefined): boolean =>
  PLANTED_CODE_REGEX.test(text ?? "") || SCRIPT_REGEX.test(text ?? "")
