import express, { NextFunction, Request, Response } from "express"

import { getNostrAccounts } from "@app/accounts/nostr-accounts"

import { checkedToNostrPubkeys } from "@domain/nostr/pubkey"

import { baseLogger } from "@services/logger"

const logger = baseLogger.child({ module: "nostr-accounts" })

// 100 keys are under 7 KB of JSON.
const BODY_LIMIT = "16kb"

// A call from inside the cluster carries none of these. One that does came
// through a proxy.
const FORWARDED_HEADERS = ["x-forwarded-for", "x-real-ip", "forwarded"]

const refuseForwarded = (req: Request, res: Response, next: NextFunction): void => {
  const forwarded = FORWARDED_HEADERS.filter((name) => req.headers[name] !== undefined)
  if (forwarded.length > 0) {
    res.status(403).json({ error: "forbidden" })
    logger.warn({ forwarded }, "refused a forwarded nostr accounts request")
    return
  }
  next()
}

// A step of answering a fault. It must not throw in its turn, and when it
// fails there is nothing left to do about it.
const quietly = (step: () => void): void => {
  try {
    step()
  } catch {}
}

// On any fault the caller gets 503 and keeps to what it knows. It must never
// read a fault as "no account holds this key".
const answerUnavailable = (res: Response, err: unknown): void => {
  quietly(() => {
    if (!res.headersSent) res.status(503).json({ error: "unavailable" })
  })
  quietly(() => logger.error({ err }, "could not answer a nostr accounts request"))
}

const answer = async (req: Request, res: Response): Promise<void> => {
  const started = Date.now()

  const pubkeys = checkedToNostrPubkeys(req.body?.pubkeys)
  if (pubkeys instanceof Error) {
    res.status(400).json({ error: "invalid request" })
    logger.warn({ reason: pubkeys.message }, "refused a nostr accounts request")
    return
  }

  const accounts = await getNostrAccounts(pubkeys)
  if (accounts instanceof Error) {
    answerUnavailable(res, accounts)
    return
  }

  res.json(accounts)
  logger.info(
    {
      asked: pubkeys.length,
      found: Object.values(accounts.accounts).filter(({ known }) => known).length,
      durationMs: Date.now() - started,
    },
    "answered a nostr accounts request",
  )
}

/**
 * POST /nostr/accounts  {"pubkeys": ["<64 lowercase hex>", ...]}
 *
 * For the group chat server, on a port that no ingress reaches. It only reads:
 * for 1 to 100 Nostr public keys it says which account holds each key and
 * where that account stands (see getNostrAccounts).
 *
 * This promise never rejects. Express does not wait for a handler's promise,
 * so every fault is caught here and answered with 503.
 */
export const nostrAccountsHandler = async (
  req: Request,
  res: Response,
): Promise<void> => {
  try {
    await answer(req, res)
  } catch (err) {
    answerUnavailable(res, err)
  }
}

// express.json hands a body it will not read (over the limit, compressed, not
// JSON) to the next error handler. Without this one that is Express's own,
// which answers with an HTML page. The body-parser error is not logged whole:
// it carries the body it could not read.
const answerBodyError = (
  err: { status?: unknown; type?: unknown },
  _req: Request,
  res: Response,
  // Express knows an error handler by its four arguments.
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  _next: NextFunction,
): void => {
  const status = err?.status
  if (typeof status === "number" && status >= 400 && status < 500) {
    res.status(400).json({ error: "invalid request" })
    logger.warn({ reason: err.type }, "refused a nostr accounts request")
    return
  }
  answerUnavailable(res, err)
}

// Everything the route needs, in order. The JSON parser is here and not on the
// app, so no other route of the trigger server reads a body.
//
// The body is read as it is sent: `inflate: false` makes the parser refuse one
// that names a Content-Encoding. The limit then counts the bytes of the request
// itself, and nothing on this route unpacks a body. The caller sends plain JSON.
export const nostrAccountsRoute = [
  refuseForwarded,
  express.json({ limit: BODY_LIMIT, inflate: false }),
  nostrAccountsHandler,
  answerBodyError,
]
