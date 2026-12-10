import { DomainError, ErrorLevel } from "@domain/shared"
import {
  ApiError,
  AuthenticationError,
  IbexClientError,
  UnexpectedResponseError,
} from "ibex-client"

export class IbexError extends DomainError {
  readonly type: string
  readonly level: ErrorLevel
  readonly httpCode?: number
  // The IBEX error text from the response body (e.g. its `error` field), when
  // there is one. Unlike `message`, it carries no stack trace or full body.
  readonly ibexMessage?: string

  constructor(err: Error, level: ErrorLevel = ErrorLevel.Critical) {
    super(err)
    this.type = err.name
    this.level = level
    this.httpCode = err instanceof ApiError ? err.httpCode : undefined
    this.ibexMessage = ibexErrorDetail(err)
  }
}

/** Short, log-safe fields for an IBEX failure: HTTP status and IBEX error text. */
export const ibexErrorLogFields = (err: IbexError) => ({
  status: err.httpCode,
  error: err.ibexMessage ?? err.type,
})

export class UnexpectedIbexResponse extends IbexError {
  constructor(message: string, level?: ErrorLevel) {
    super(new UnexpectedResponseError(message), level)
  }
}

export class ParseError extends IbexError {}

export class InsufficientIbexBalance extends IbexError {
  // Full vendor detail, preserved verbatim for logs/spans (pino's error
  // serializer picks up own enumerable properties).
  readonly detail?: string

  constructor(err: Error, level: ErrorLevel = ErrorLevel.Info, detail?: string) {
    super(err, level)
    this.detail = detail
    // error-map forwards `message` to the GraphQL client verbatim (the
    // INSUFFICIENT_BALANCE case sets message = error.message). Keep it the
    // human-readable IBEX detail — never the wrapped error's stack trace —
    // but strip the trailing internal IBEX account UUID ("... account: <id>"):
    // end users must never see vendor-internal identifiers on the failure
    // screen. The unstripped detail stays on `this.detail`.
    this.message =
      detail?.replace(/[.,]?\s*account:\s*\S+\s*$/i, "") ?? "insufficient balance"
  }
}
export class CompletedInvoice extends IbexError {}

/**
 * IBEX refused a send or a fee estimate because the amount is under its
 * minimum. Seen on the on-chain endpoints as
 * `400 {"error":"minimum amount is 5500 Satoshi"}`.
 *
 * This is the payer's input, not a fault, so the level defaults to Info. The
 * minimum is IBEX's to set and to change: it is read out of the response and
 * never hard-coded here.
 */
export class IbexAmountBelowMinimum extends IbexError {
  // Full vendor detail, preserved verbatim for logs/spans.
  readonly detail?: string
  readonly minimumSats?: number

  constructor(err: Error, level: ErrorLevel = ErrorLevel.Info, detail?: string) {
    super(err, level)
    this.detail = detail
    const sats = minimumSatsFromIbexText(detail ?? err.message)
    this.minimumSats = sats
    // error-map forwards `message` to the GraphQL client verbatim, so it is
    // written for the payer and never carries the wrapped error's stack.
    this.message =
      sats === undefined
        ? "This amount is below the minimum for this payment. Enter a larger amount."
        : `This amount is below the minimum of ${sats.toLocaleString("en-US")} sats. Enter a larger amount.`
  }
}

const minimumSatsFromIbexText = (text: string): number | undefined => {
  const match = text.match(/minimum amount is\s+(\d[\d,]*)\s*sat/i)
  if (!match) return undefined
  const sats = Number(match[1].replace(/,/g, ""))
  return Number.isSafeInteger(sats) && sats > 0 ? sats : undefined
}

/**
 * IBEX accepted the request but the response carries no recognisable payment
 * status, so we cannot say whether funds moved. Distinct from the generic
 * UnexpectedIbexResponse so this condition — money may or may not have left a
 * user's wallet — is greppable and alertable on its own. Never returned to
 * clients: the send resolvers record it and report the payment as still in
 * flight, the only honest reading of "we don't know yet".
 *
 * SEVERITY: the default is **Warn**, and Warn is the honest level until a real
 * response from either send endpoint has been captured. Neither `payInvoiceV2`
 * nor `payToLnurl` has an observed 200/201 in this repo — the committed
 * fixtures under test/flash/mocks/ibex/ are the vendor's openapi examples — so
 * an unreadable response may well be a rail's ordinary shape rather than an
 * incident, and paging on every send of that rail would be an outage, not a
 * severity. Raise the default (or pass Critical at a specific call site) once a
 * capture proves the payment-level fields are populated. The level is honoured
 * by the recorder in ./payment-status, which passes `level: error.level`
 * straight through to the span.
 *
 * `uncorroboratedOutcome` names a terminal outcome IBEX *claimed* in the
 * top-level `status` field and this codebase refused to honour uncorroborated.
 * It is what tells that same recorder how loud to be: a response that reported
 * nothing at all is an ordinary in-flight payment and gets a span event, while
 * one carrying an unhonoured SUCCEEDED/FAILED is a genuine field-level
 * disagreement and gets a recorded exception (which sets the span status to
 * ERROR). See the doc block on `recordUnconfirmed` in ./payment-status.
 */
export class UnconfirmedIbexPayment extends IbexError {
  readonly uncorroboratedOutcome?: "SUCCEEDED" | "FAILED"

  constructor(
    message: string,
    level: ErrorLevel = ErrorLevel.Warn,
    uncorroboratedOutcome?: "SUCCEEDED" | "FAILED",
  ) {
    super(new UnexpectedResponseError(message), level)
    this.uncorroboratedOutcome = uncorroboratedOutcome
  }
}

/**
 * IBEX answered 200/201 and the response says the payment FAILED — a definite,
 * corroborated negative, not an unreadable one. Distinct from
 * `UnconfirmedIbexPayment` ("we cannot tell") and from the generic `IbexError`
 * ("the call itself errored"): this is the shape that sails through any caller
 * which only checks `resp instanceof IbexError`, letting downstream side
 * effects fire behind a lightning payment that never settled.
 */
export class FailedIbexPayment extends IbexError {
  constructor(message: string, level: ErrorLevel = ErrorLevel.Warn) {
    super(new IbexClientError(message), level)
  }
}

/**
 * Best-effort extraction of the IBEX error text from a failed call.
 * Shapes handled:
 *  - ibex-client > 3.2.0 (lnflash/ibex-client#6): ApiError carries the parsed
 *    body on `ibexResponse` and the extracted text on `ibexMessage`
 *  - the generated api SDK's FetchError: parsed JSON body on `.data`,
 *    typically `{ "error": "..." }`, sometimes `{ "message": "..." }` or text.
 *    No live caller passes this shape anymore — the payInvoice raw-fetch seam
 *    was collapsed onto the SDK path (lnflash/flash#478) — but the fallback is
 *    a few lines and keeps this helper safe for any future raw caller.
 */
export const ibexErrorDetail = (e: unknown): string | undefined => {
  if (typeof e !== "object" || e === null) return undefined
  const { ibexMessage, data } = e as { ibexMessage?: unknown; data?: unknown }
  if (typeof ibexMessage === "string" && ibexMessage !== "") return ibexMessage
  if (typeof data === "string" && data !== "") return data
  if (typeof data === "object" && data !== null) {
    const record = data as Record<string, unknown>
    if (typeof record.error === "string" && record.error !== "") return record.error
    if (typeof record.message === "string" && record.message !== "") return record.message
  }
  return undefined
}

// The single needle list mapping IBEX error prose to a typed error class.
// Matching is case-insensitive (the haystack is lowercased once here) so a
// vendor rewording like "Insufficient Balance" cannot silently revert
// classification to the generic path. errorHandler classifies through this
// helper — never add a needle anywhere else.
const classifyIbexErrorText = (
  text: string,
):
  | typeof InsufficientIbexBalance
  | typeof CompletedInvoice
  | typeof IbexAmountBelowMinimum
  | undefined => {
  const haystack = text.toLowerCase()
  if (haystack.includes("insufficient balance")) return InsufficientIbexBalance
  if (haystack.includes("payment already prepared")) return CompletedInvoice
  if (haystack.includes("minimum amount is")) return IbexAmountBelowMinimum
  return undefined
}

export const errorHandler = <T>(
  e: T | IbexClientError | AuthenticationError | ApiError,
): T | IbexError => {
  if (e instanceof AuthenticationError) return new IbexError(e, ErrorLevel.Critical)
  if (e instanceof ApiError) {
    // Classify against the structured body detail when the error carries one
    // (ibex-client >= 3.3.0's ApiError extracts it onto `ibexMessage`), and
    // against `message` otherwise — a defensive fallback for shapes that only
    // embed the body text in the message. Body-carrying shapes are checked
    // first so a stack that happens to contain a needle can't misclassify.
    const detail = ibexErrorDetail(e)
    const classified = classifyIbexErrorText(detail ?? e.message)
    if (classified === InsufficientIbexBalance)
      return new InsufficientIbexBalance(e, ErrorLevel.Info, detail)
    if (classified === CompletedInvoice) return new CompletedInvoice(e, ErrorLevel.Info)
    if (classified === IbexAmountBelowMinimum)
      return new IbexAmountBelowMinimum(e, ErrorLevel.Info, detail)
    // Unclassified path: an unrecognized IBEX 400 must still log what IBEX
    // actually said. ibex-client >= 3.3.0's ApiError already appends
    // "IBEX response (<code>): <detail>" to its own message, so only carry
    // the detail when the message doesn't already contain it (older or raw
    // shapes with a stack-only message). Build a new IbexError rather than
    // mutating `e`, which the caller may still hold.
    if (detail !== undefined) {
      const generic = new IbexError(e, ErrorLevel.Warn)
      if (!generic.message.includes(detail))
        generic.message = `${detail}\n${generic.message}`
      return generic
    }
  }
  if (e instanceof IbexClientError) return new IbexError(e, ErrorLevel.Warn)
  return e
}
