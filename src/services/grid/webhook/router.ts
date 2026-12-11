import express, { Request, Response } from "express"

import { GridConfig } from "@config"
import { GridWebhookEnvelope } from "@services/grid/types"
import { baseLogger } from "@services/logger"
import {
  claimEvent,
  markEventDone,
  releaseEvent,
} from "@services/mongoose/grid-webhook-events"

import { dispatchGridEvent } from "./dispatch"
import { publicKeyParses, verifyGridSignature } from "./verify-signature"

const logger = baseLogger.child({ module: "grid-webhook" })

// The dedupe row lives 30 days (TTL), so an older envelope could be replayed past it. The
// signature covers the timestamp, so a replay cannot move it forward.
const MAX_EVENT_AGE_MS = 29 * 24 * 60 * 60 * 1000

const parseEnvelope = (raw: Buffer): GridWebhookEnvelope | undefined => {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw.toString("utf8"))
  } catch {
    return undefined
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return undefined
  }
  const { id, type, timestamp, data } = parsed as Record<string, unknown>
  if (typeof id !== "string" || id.length === 0) return undefined
  if (typeof type !== "string" || type.length === 0) return undefined
  if (typeof timestamp !== "string" || Number.isNaN(Date.parse(timestamp))) {
    return undefined
  }
  return { id, type, timestamp, data }
}

// Steps (a) to (e) of the card webhook. Returns the HTTP status to send. Logs event id, type
// and outcome only, never the body.
//
// Delivery of side effects (the purchase push) is at least once: a crash after dispatch and
// before markEventDone leaves the claim `processing`, so Grid's retry reclaims it after 120 s
// and the push can repeat. Accepted for the sandbox demo.
export const handleGridWebhook = async ({
  raw,
  header,
  now,
}: {
  raw: Buffer
  header: string | undefined
  now: Date
}): Promise<number> => {
  if (!GridConfig.enabled) return 503

  const verified = verifyGridSignature({
    raw,
    header,
    publicKeyPem: GridConfig.webhook.publicKey,
  })
  if (!verified) {
    if (!publicKeyParses(GridConfig.webhook.publicKey)) {
      logger.error({ outcome: "webhook-key-unusable" }, "grid webhook refused")
    } else {
      logger.warn({ outcome: "bad-signature" }, "grid webhook refused")
    }
    return 401
  }

  const envelope = parseEnvelope(raw)
  if (envelope === undefined) {
    logger.warn({ outcome: "bad-envelope" }, "grid webhook refused")
    return 400
  }
  const { id: eventId, type } = envelope

  if (now.getTime() - Date.parse(envelope.timestamp) > MAX_EVENT_AGE_MS) {
    logger.info({ eventId, type, outcome: "too-old" }, "grid webhook ignored")
    return 200
  }

  const claim = await claimEvent({ eventId, type, now })
  if (claim instanceof Error) {
    logger.error({ eventId, type, outcome: "claim-failed" }, "grid webhook")
    return 500
  }
  if (claim === "done") {
    logger.info({ eventId, type, outcome: "duplicate" }, "grid webhook")
    return 200
  }
  // Never 409: Grid stops retrying on it. A 500 makes it try again later.
  if (claim === "in-flight") {
    logger.info({ eventId, type, outcome: "in-flight" }, "grid webhook")
    return 500
  }

  let result: true | Error
  try {
    result = await dispatchGridEvent(envelope)
  } catch (error) {
    result = error instanceof Error ? error : new Error("dispatch threw")
  }

  if (result instanceof Error) {
    const released = await releaseEvent(eventId)
    logger.error(
      {
        eventId,
        type,
        outcome: "dispatch-failed",
        errorName: result.name,
        released: !(released instanceof Error),
      },
      "grid webhook",
    )
    return 500
  }

  const marked = await markEventDone(eventId)
  if (marked instanceof Error) {
    // Grid gets 200 and stops; the row stays `processing` and is reclaimed only if Grid
    // sends the event again.
    logger.error({ eventId, type, outcome: "mark-done-failed" }, "grid webhook")
    return 200
  }
  logger.info({ eventId, type, outcome: claim }, "grid webhook handled")
  return 200
}

const headerValue = (value: string | string[] | undefined): string | undefined =>
  Array.isArray(value) ? value[0] : value

export const gridWebhookRouter = express.Router({ caseSensitive: true })

gridWebhookRouter.use(express.raw({ type: "*/*", limit: "256kb" }))

gridWebhookRouter.post("/", async (req: Request, res: Response) => {
  const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0)
  let status = 500
  try {
    status = await handleGridWebhook({
      raw,
      header: headerValue(req.headers["x-grid-signature"]),
      now: new Date(),
    })
  } catch {
    logger.error({ outcome: "unhandled" }, "grid webhook")
  }
  res.status(status).end()
})

// Body-parser failures would otherwise reach Express's default HTML handler. No internals.
gridWebhookRouter.use(
  (
    err: Error & { type?: string },
    _req: Request,
    res: Response,
    // Express identifies an error handler by its arity.
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    _next: express.NextFunction,
  ) => {
    if (err.type === "entity.too.large") return res.status(413).end()
    return res.status(400).end()
  },
)

export default gridWebhookRouter
