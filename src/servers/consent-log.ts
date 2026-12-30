import cors from "cors"
import express, { NextFunction, Request, Response } from "express"

import { UNSECURE_IP_FROM_REQUEST_OBJECT } from "@config"
import { parseIps } from "@domain/accounts-ips"
import { checkedToConsentLogSubmission } from "@domain/consent-log"
import { RateLimitConfig } from "@domain/rate-limit"
import { RateLimiterExceededError } from "@domain/rate-limit/errors"
import { ValidationError } from "@domain/shared"
import { baseLogger } from "@services/logger"
import { ConsentLogRepository } from "@services/mongoose/models/consent-log"
import { consumeLimiter } from "@services/rate-limit"
import { hashToken } from "@utils"

// POST /consent/log — compliance evidence from the getflash.io/invite landing
// page (ENG-568). The page has sent these records since launch with the call
// wrapped fail-open; this endpoint finally persists them.
//
// Anonymous by design: the submitter is an invitee with no session. That makes
// this a public unauthenticated write, so it is deliberately narrow —
// tiny body cap, strict field validation, per-IP rate limit, and the invite
// token stored only as a hash. Responses carry no body on success (204) and
// no internals on failure.

const consentLogRouter = express.Router({ caseSensitive: true })

// The submitter is a browser on getflash.io posting cross-origin to
// api.flashapp.me — without CORS the preflight fails and the (fail-open)
// page call silently drops every record. No credentials involved.
// Both the apex and www hosts are allowed: if a visitor reaches the invite
// page at www.getflash.io (or the www→apex redirect hasn't happened before
// the page fires its fail-open POST), an apex-only allowlist would silently
// drop those records — the original incident, resurrected for that subset.
consentLogRouter.use(cors({ origin: ["https://getflash.io", "https://www.getflash.io"] }))

// Resolves the caller's IP and consumes the per-IP rate limit BEFORE
// express.json() gets a chance to run. This has to be router-level
// middleware, not logic inside the /log handler: express.json() routes a
// parse failure (oversized body -> "entity.too.large", malformed JSON ->
// "entity.parse.failed") straight to the error handler below, skipping the
// route handler entirely. If the limiter were only consumed inside that
// handler, an attacker could flood this endpoint at wire speed with
// oversized/malformed bodies and never touch the limiter — only a
// well-formed submission would ever be capped. Consuming here means every
// request that reaches this router is charged against the bucket
// regardless of whether its body goes on to parse.
const enforceConsentLogRateLimit = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  // Same header conventions as the rest of the public surface: x-real-ip
  // from ingress, x-forwarded-for as fallback (graphql-main-server does the
  // same). A missing IP would collapse the rate limit into one global
  // bucket, so treat it as an infrastructure fault, not an open door.
  const ipString = UNSECURE_IP_FROM_REQUEST_OBJECT
    ? req.ip
    : req.headers["x-real-ip"] || req.headers["x-forwarded-for"]
  const ip = parseIps(ipString)
  if (!ip) {
    baseLogger.error(
      { headers: { "x-real-ip": req.headers["x-real-ip"] } },
      "consent-log request has no resolvable client IP",
    )
    return res.status(503).json({ error: "temporarily unavailable" })
  }

  const limited = await consumeLimiter({
    rateLimitConfig: RateLimitConfig.consentLog,
    keyToConsume: ip,
  })
  if (limited instanceof RateLimiterExceededError) {
    return res.status(429).json({ error: "too many requests" })
  }
  if (limited instanceof Error) {
    // Rate-limit store fault. Evidence collection must not become a way to
    // probe infrastructure health — refuse rather than fail open on a public
    // write endpoint.
    baseLogger.error({ error: limited }, "consent-log rate limiter unavailable")
    return res.status(503).json({ error: "temporarily unavailable" })
  }

  // Hand the resolved IP to the route handler (it's stored on the record)
  // without re-deriving it from headers a second time.
  res.locals.consentLogIp = ip
  return next()
}

consentLogRouter.use(enforceConsentLogRateLimit)

consentLogRouter.use(express.json({ limit: "8kb" }))

consentLogRouter.post("/log", async (req, res) => {
  const ip = res.locals.consentLogIp as IpAddress

  const submission = checkedToConsentLogSubmission(req.body)
  if (submission instanceof ValidationError) {
    return res.status(400).json({ error: submission.message })
  }

  try {
    await ConsentLogRepository.create({
      version: submission.version,
      consents: submission.consents,
      // Raw token never touches disk — same rule the invites collection
      // follows (it stores tokenHash only).
      inviteTokenHash: submission.token ? hashToken(submission.token) : undefined,
      sourceUrl: submission.sourceUrl,
      userAgent: submission.userAgent,
      clientTimestamp: submission.clientTimestamp,
      ip,
      receivedAt: new Date(),
    })
  } catch (err) {
    baseLogger.error({ error: err }, "consent-log persist failed")
    return res.status(500).json({ error: "could not record consent" })
  }

  return res.status(204).send()
})

// Body-parser failures (malformed JSON, oversized body) would otherwise fall
// through to Express's default handler, which answers with HTML — including a
// stack trace outside production. Keep the contract: JSON only, no internals.
consentLogRouter.use(
  (
    err: Error & { type?: string },
    _req: Request,
    res: Response,
    // Express identifies an error handler by its arity — the 4th arg is
    // required even though this terminal handler never calls it.
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    _next: NextFunction,
  ) => {
    if (err.type === "entity.too.large") {
      return res.status(413).json({ error: "body too large" })
    }
    if (err.type === "entity.parse.failed") {
      return res.status(400).json({ error: "invalid body" })
    }
    baseLogger.error({ error: err }, "consent-log unhandled error")
    return res.status(500).json({ error: "could not record consent" })
  },
)

// Used by the app-level PinoHttp access logger (graphql-server.ts). pino-http
// re-evaluates customProps at response finish — by then express.json() inside
// this router has populated req.body, so logging the raw body would write the
// raw invite token to the access logs on every status path (204/400/429/503).
// Same rule as the invites collection: the raw token never touches disk.
// (authRouter dodges this by mounting BEFORE PinoHttp; the consent router
// mounts after it so the public write path still gets an access-log line.)
//
// Gated on res.locals.consentLogIp, not the request URL. Two rounds of
// URL-string matching here each shipped a distinct bypass that leaked a raw
// token into the access log: req.url loses the "/consent" mount prefix that
// Express strips before dispatching into the router (originalUrl fixed
// that), and matching "/consent/" with a trailing slash to avoid swallowing
// a sibling route like "/consent-status" let a bare "POST /consent" (no
// trailing slash, no "/log") straight through unredacted — Express still
// dispatches that request into this router's middleware (so the rate
// limiter runs and express.json() parses a real body) before it falls
// through to a 404 with no matching route, and pino-http logs the
// now-populated req.body at response finish regardless of the 404.
// consentLogIp is the one signal immune to path-shape bypasses: it's set
// unconditionally by enforceConsentLogRateLimit, router-level middleware
// that runs for every request Express dispatches into this router no
// matter which path it targets or whether any route inside ultimately
// matches it.
export const redactConsentBodyForLog = (
  res: { locals?: { consentLogIp?: unknown } },
  body: unknown,
) => (res.locals?.consentLogIp !== undefined ? "[consent body redacted]" : body)

const WEBHOOK_CARD_PATH = "/webhooks/card"

// Variable keys whose presence anywhere in a GraphQL body's `variables` drops the whole
// `variables` from the access log. Keyed on the data, not the query text: the app sends
// persisted queries, whose first request carries only a hash and the operation name.
const SENSITIVE_VARIABLE_KEYS = new Set(["legalname"])
const CARD_OPERATION = /virtualcard|visacard/i
const MAX_DEPTH = 8

const hasSensitiveKey = (value: unknown, depth = 0): boolean => {
  if (depth > MAX_DEPTH || typeof value !== "object" || value === null) return false
  if (Array.isArray(value)) return value.some((item) => hasSensitiveKey(item, depth + 1))
  return Object.entries(value as Record<string, unknown>).some(
    ([key, item]) =>
      SENSITIVE_VARIABLE_KEYS.has(key.toLowerCase()) || hasSensitiveKey(item, depth + 1),
  )
}

const redactCardVariables = (body: unknown): unknown => {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return body
  const { query, operationName, variables } = body as Record<string, unknown>
  if (variables === undefined) return body
  // Apollo also accepts `variables` as a JSON string: judge it by its text.
  const sensitive =
    typeof variables === "string"
      ? /legalname/i.test(variables)
      : hasSensitiveKey(variables)
  const cardOperation =
    (typeof query === "string" && CARD_OPERATION.test(query)) ||
    (typeof operationName === "string" && CARD_OPERATION.test(operationName))
  if (!cardOperation && !sensitive) return body
  return { ...(body as Record<string, unknown>), variables: "[redacted]" }
}

// A Kratos session token signs its holder in, so it never belongs in a log. Masked by
// value wherever it stands (inline in the query text and in string-typed variables too),
// and by key for a token of any other shape. The rest of the body stays readable.
const SESSION_TOKEN = /ory_st_[a-zA-Z0-9_-]+/g
const TOKEN_KEYS = new Set(["authtoken"])

// A login code or password is as good as a token while it lasts, and a fixed one lasts.
// Masked by key at any depth, and in text: a literal in the query, or string-typed
// variables. `code: $code` and `$code: OneTimeAuthCode!` in a query are left readable.
const CODE_KEYS = new Set(["code", "totpcode", "password"])
const CODE_IN_TEXT = /\b((?:totp)?code|password)(\\*"?\s*:\s*)(?:(?:\\*")+[^"\\]*|\d+)/gi

const maskTokens = (value: unknown, depth = 0): unknown => {
  if (typeof value === "string") {
    return value.replace(SESSION_TOKEN, "[token]").replace(CODE_IN_TEXT, '$1$2"[code]')
  }
  if (typeof value !== "object" || value === null || Buffer.isBuffer(value)) return value
  if (depth > MAX_DEPTH) return "[nested too deep to check]"
  if (Array.isArray(value)) {
    const items = value.map((item) => maskTokens(item, depth + 1))
    return items.some((item, i) => item !== value[i]) ? items : value
  }
  const entries = Object.entries(value as Record<string, unknown>)
  const maskEntry = (key: string, item: unknown): unknown => {
    if (TOKEN_KEYS.has(key.toLowerCase())) return "[token]"
    if (CODE_KEYS.has(key.toLowerCase())) return "[code]"
    return maskTokens(item, depth + 1)
  }
  const masked = entries.map(([key, item]) => [key, maskEntry(key, item)])
  return masked.some(([, item], i) => item !== entries[i][1])
    ? Object.fromEntries(masked)
    : value
}

// The access-log url: a GraphQL GET carries its variables in the query string, so the
// query string is dropped for /graphql.
export const redactUrlForLog = (url: string | undefined): string | undefined =>
  url !== undefined && /^\/graphql(\?|$)/i.test(url) ? url.split("?")[0] : url

// The access-log body for every request (graphql-server.ts customProps). Keeps the consent
// rule above as it is; drops the card webhook body entirely (a signed provider event); and
// replaces a GraphQL body's `variables` when any key inside them is a sensitive one (the
// start mutation's `legalName`) or the query or operation name is a card operation. Batched
// GraphQL bodies are checked entry by entry. Session tokens, login codes and passwords are
// masked in every body. A body with nothing to hide comes back unchanged.
export const redactBodyForLog = (
  req: { originalUrl?: string; url?: string },
  res: { locals?: { consentLogIp?: unknown } },
  body: unknown,
): unknown => {
  // Express matches routes case-insensitively, so the redaction does too.
  const url = (req.originalUrl ?? req.url ?? "").toLowerCase()
  if (url.startsWith(WEBHOOK_CARD_PATH)) return undefined
  const consentChecked = redactConsentBodyForLog(res, body)
  if (consentChecked !== body) return consentChecked
  if (Array.isArray(body)) {
    const entries = body.map(redactCardVariables)
    return maskTokens(entries.some((entry, i) => entry !== body[i]) ? entries : body)
  }
  return maskTokens(redactCardVariables(body))
}

export default consentLogRouter
