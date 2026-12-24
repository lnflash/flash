import { Request, Response } from "express"

import { getEdgeAddresses } from "@app/accounts/edge-addresses"

import { baseLogger } from "@services/logger"

const MAX_ASKED = 50

/**
 * GET /edge/addresses?ask=203.0.113.7,203.0.113.8
 *
 * For the edge guard, on a port that no ingress reaches. It only reads, so a
 * caller inside the cluster can learn blocked addresses here but block nobody.
 * On a fault it answers 503 and the guard keeps to what it knows.
 */
export const edgeAddressesHandler = async (
  req: Request,
  res: Response,
): Promise<void> => {
  const ask = typeof req.query.ask === "string" ? req.query.ask.split(",") : []
  if (ask.length > MAX_ASKED) {
    res.status(400).json({ error: `ask for at most ${MAX_ASKED} addresses` })
    return
  }

  let result: Awaited<ReturnType<typeof getEdgeAddresses>>
  try {
    result = await getEdgeAddresses(ask as IpAddress[])
  } catch (err) {
    result = err instanceof Error ? err : new Error(String(err))
  }
  if (result instanceof Error) {
    baseLogger.error({ err: result }, "could not list addresses for the edge guard")
    res.status(503).json({ error: "unavailable" })
    return
  }
  res.json(result)
}
