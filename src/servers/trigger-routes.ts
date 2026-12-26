import express from "express"

import { isNostrAccountsEndpointEnabled } from "@config"

import { baseLogger } from "@services/logger"

import { edgeAddressesHandler } from "./middlewares/edge-addresses"
import healthzHandler from "./middlewares/healthz"
import { nostrAccountsRoute } from "./middlewares/nostr-accounts"

const logger = baseLogger.child({ module: "trigger" })

/**
 * The HTTP side of the trigger server: the health check, and the read-only
 * endpoints that other services inside the cluster call. No ingress reaches
 * this port.
 *
 * POST /nostr/accounts is registered only where `nostrAccounts` is true.
 * Elsewhere the route does not exist and the path answers 404 like any other
 * unknown one. Left out, `nostrAccounts` is the yaml switch
 * `nostrAccountsEndpoint.enabled`, off by default: the trigger process leaves
 * it out, so the switch is read here and nowhere else.
 */
export const triggerRoutes = ({
  nostrAccounts = isNostrAccountsEndpointEnabled(),
}: {
  nostrAccounts?: boolean
} = {}): express.Express => {
  const app = express()
  app.get(
    "/healthz",
    healthzHandler({
      checkDbConnectionStatus: true,
      checkRedisStatus: true,
      checkLndsStatus: false,
      checkBriaStatus: false,
    }),
  )
  app.get("/edge/addresses", edgeAddressesHandler)
  if (nostrAccounts) {
    app.post("/nostr/accounts", ...nostrAccountsRoute)
    logger.info("POST /nostr/accounts is registered")
  }
  return app
}
