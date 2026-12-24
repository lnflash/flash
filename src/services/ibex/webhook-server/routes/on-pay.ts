import express, { Request, Response } from "express"
import cors, { CorsOptions } from "cors"
import rateLimitMiddleware from "express-rate-limit"

import { AbuseStrikeReasons, recordAbuseStrike } from "@app/accounts/record-abuse-strike"
import { DEFAULT_CASH_WALLET_CLIENT_CAPABILITIES } from "@app/cash-wallet-cutover/client-capability"
import { WalletsRepository } from "@services/mongoose/wallets"
import { ZapRequestModel } from "@services/mongoose/zap-request"
import { LnurlInvoiceModel } from "@services/mongoose/lnurl-invoice"
import { baseLogger as logger } from "@services/logger"
import { AccountsRepository } from "@services/mongoose"
import Ibex from "@services/ibex/client"
import { ibexWebhookPaths, ibexWebhookEndpoints } from "@services/ibex/webhook-config"
import { recordExceptionInCurrentSpan } from "@services/tracing"
import { AccountStatus } from "@domain/accounts/primitives"
import { ErrorLevel } from "@domain/shared"
import { WalletType } from "@domain/wallets"
import { extractPaymentHashFromBolt11 } from "@utils"
import {
  internalTargetOf,
  isSsrfBlockedError,
  ssrfFetch,
  validatePublicHttpUrl,
} from "@utils/ssrf-guard"

import { authenticate, logRequest, validateIbexIp } from "../middleware"

const lnurlCorsOptions: CorsOptions = {
  origin: [
    "https://flashapp.me",
    "https://www.flashapp.me",
    "https://getflash.io",
    "https://www.getflash.io",
    "http://localhost:3000",
    "http://localhost:4002",
  ],
  methods: ["GET"],
}

const publicLnurlRateLimit = rateLimitMiddleware({
  windowMs: 60_000,
  limit: 120,
  standardHeaders: true,
  legacyHeaders: false,
})

// LUD-21 wallets poll verify every 1-2s; a dedicated bucket keeps that
// polling from ever consuming the payment callback's budget (B3).
const verifyRateLimit = rateLimitMiddleware({
  windowMs: 60_000,
  limit: 60,
  standardHeaders: true,
  legacyHeaders: false,
})

const webhookRateLimit = rateLimitMiddleware({
  windowMs: 60_000,
  limit: 120,
  standardHeaders: true,
  legacyHeaders: false,
})

const paths = ibexWebhookPaths.onPay

const PAYMENT_HASH_RE = /^[0-9a-f]{64}$/i
const MAX_LNURL_METADATA_BYTES = 8192

// Every URL the SSRF guard refuses on this route, on the span as well as in
// the log. The https-only policy is a cutover on a live payments path — a
// wallet whose stored lnurlp decodes to http:// used to work and now 502s —
// and a log line is not something you can alert on or graph. Warn, not
// Critical: one user with a stale lnurlp is expected noise; a step change in
// the rate is the signal, and the stage attribute says which hop refused.
const recordBlockedLnurlUrl = ({
  err,
  stage,
  username,
  payeeId,
}: {
  err: unknown
  stage: "lnurlp-callback" | "invoice-callback" | "redirect-or-connect"
  username?: unknown
  payeeId?: AccountId
}) => {
  // The payee chose the address. Counted and reported, never locked: anyone can
  // call this route, and a wallet provider's DNS fault would look the same.
  if (payeeId && internalTargetOf(err)) {
    recordAbuseStrike({
      accountId: payeeId,
      reason: AbuseStrikeReasons.internalTarget,
      maxMode: "log-only",
    })
  }
  recordExceptionInCurrentSpan({
    error: err,
    level: ErrorLevel.Warn,
    fallbackMsg: "LNURL-pay: blocked unsafe URL",
    attributes: {
      "lnurlpay.blocked": true,
      "lnurlpay.blocked.stage": stage,
      ...(typeof username === "string" ? { "lnurlpay.blocked.username": username } : {}),
    },
  })
}

// IBEX invoice states: 0 OPEN / 1 SETTLED / 2 CANCEL / 3 ACCEPTED. The
// preimage is proof of payment, so its release is gated on the single strict
// signal (state.id === 1), same as payment-status-checker.
const IBEX_INVOICE_STATE_SETTLED = 1

// Settled results are immutable — cache them so wallet polling and
// attacker-supplied hashes don't amplify into repeated IBEX calls. Bounded
// FIFO: at 10k entries the oldest are evicted.
const settledVerifyCache = new Map<
  string,
  { settled: true; preimage: string | null; pr: string }
>()
const SETTLED_CACHE_MAX = 10_000

export const buildVerifyUrl = (paymentHash: string): string =>
  ibexWebhookEndpoints.onPay.verify.replace(":paymentHash", paymentHash)

const lnurlVerifyNotFound = (resp: Response) =>
  // LNURL convention (LUD-06 lineage) is HTTP 200 with a status:ERROR body —
  // some wallet libs treat non-2xx as transport failure and never parse it.
  resp.json({ status: "ERROR", reason: "Not found" })

// LUD-21: settlement check, scoped to invoices ISSUED BY the LNURL-pay
// callback above (recorded in LnurlInvoiceModel). Payment hashes are not
// secrets — routing nodes and anyone shown the invoice see them — so verify
// must not answer for arbitrary Flash/IBEX invoices. Public endpoint,
// permissive CORS: web wallets poll it cross-origin.
export const lnurlVerifyHandler = async (req: Request, resp: Response) => {
  try {
    const rawHash = req.params.paymentHash
    if (!rawHash || !PAYMENT_HASH_RE.test(rawHash)) {
      return lnurlVerifyNotFound(resp)
    }
    const paymentHash = rawHash.toLowerCase()

    const cached = settledVerifyCache.get(paymentHash)
    if (cached) {
      return resp.json({ status: "OK", ...cached })
    }

    // Scope check first: unknown hashes never reach IBEX
    const issued = await LnurlInvoiceModel.exists({ invoiceHash: paymentHash })
    if (!issued) {
      logger.info(
        { route: "lnurl-verify", hashPrefix: paymentHash.slice(0, 8) },
        "verify: hash not issued by this proxy",
      )
      return lnurlVerifyNotFound(resp)
    }

    const invoice = await Ibex.invoiceFromHash(paymentHash as PaymentHash)
    if (invoice instanceof Error || !invoice.bolt11) {
      logger.warn(
        { route: "lnurl-verify", hashPrefix: paymentHash.slice(0, 8) },
        "verify: issued hash not resolvable at IBEX",
      )
      return lnurlVerifyNotFound(resp)
    }

    const settled = invoice.state?.id === IBEX_INVOICE_STATE_SETTLED
    const result = {
      settled,
      preimage: settled && invoice.preImage ? invoice.preImage : null,
      pr: invoice.bolt11,
    }

    if (settled) {
      if (settledVerifyCache.size >= SETTLED_CACHE_MAX) {
        const oldest = settledVerifyCache.keys().next().value
        if (oldest) settledVerifyCache.delete(oldest)
      }
      settledVerifyCache.set(paymentHash, { ...result, settled: true })
    }

    logger.info(
      { route: "lnurl-verify", hashPrefix: paymentHash.slice(0, 8), settled },
      "verify: answered",
    )
    return resp.json({ status: "OK", ...result })
  } catch (err) {
    logger.error({ err }, "LNURL-pay verify failed")
    return lnurlVerifyNotFound(resp)
  }
}

const router = express.Router()

router.get(
  paths.lnurl,
  publicLnurlRateLimit,
  cors(lnurlCorsOptions),
  logRequest,
  async (req: Request, resp: Response) => {
    let payeeId: AccountId | undefined
    try {
      const { username } = req.params
      const { amount, nostr, comment, expectedWalletId, checkRecipient } = req.query
      if (!username) return resp.status(400).json({ error: "username is required" })
      if (
        expectedWalletId !== undefined &&
        (typeof expectedWalletId !== "string" ||
          !/^[a-zA-Z0-9_-]{1,96}$/.test(expectedWalletId))
      ) {
        return resp.status(400).json({ error: "Invalid expected wallet" })
      }
      if (
        checkRecipient !== undefined &&
        (checkRecipient !== "1" || amount !== undefined)
      ) {
        return resp.status(400).json({ error: "Invalid recipient check" })
      }
      if (!amount && !checkRecipient)
        return resp.status(400).json({ error: "amount is required" })

      let requestEvent: unknown = null
      if (nostr) {
        try {
          requestEvent = JSON.parse(decodeURIComponent(nostr as string))
        } catch (err) {
          logger.warn({ err, nostr }, "Failed to decode nostr in proxy callback")
          requestEvent = null
        }
      }
      // 1. Lookup wallet for the user
      const account = await AccountsRepository().findByUsername(username as Username)
      if (account instanceof Error) {
        return resp.status(404).json({ error: "User not found" })
      }
      payeeId = account.id
      const scoped = expectedWalletId !== undefined || checkRecipient === "1"
      let recipient = account.defaultWalletId
      let presentedWalletId = recipient
      if (scoped) {
        // A locked or closed merchant cannot use what it receives; refuse
        // before resolving anything, like the other POS receive paths.
        if (account.status !== AccountStatus.Active) {
          return resp
            .status(409)
            .json({ error: "Cannot verify a single receiving wallet" })
        }
        // The POS resolves the public cash wallet. The account's old default can point
        // elsewhere, and a split or cutover can separate the displayed and credited wallets.
        const { resolveCashWalletPresentationForAccount } = await import(
          "@app/cash-wallet-cutover/presentation-for-account"
        )
        const { hasEnabledSplits } = await import("@app/payment-splits/receive-account")
        const view = await resolveCashWalletPresentationForAccount({
          account,
          client: DEFAULT_CASH_WALLET_CLIENT_CAPABILITIES,
          provisionMissingWallet: false,
        })
        if (
          view instanceof Error ||
          (await hasEnabledSplits(view.defaultWalletId)) !== false ||
          (view.activeSettlementWallet.id !== view.defaultWalletId &&
            (await hasEnabledSplits(view.activeSettlementWallet.id)) !== false)
        ) {
          return resp
            .status(409)
            .json({ error: "Cannot verify a single receiving wallet" })
        }
        presentedWalletId = view.defaultWalletId
        recipient = view.activeSettlementWallet.id
      }
      const wallet = await WalletsRepository().findById(recipient)
      if (!wallet || wallet instanceof Error) {
        return resp.status(404).json({ error: "No wallet found for this user" })
      }
      // Sweep clients must bind the issued invoice to the same checking wallet
      // this request actually resolved. An older server omits the attestation.
      if (
        (expectedWalletId !== undefined && wallet.id !== expectedWalletId) ||
        (scoped &&
          (wallet.accountId !== account.id ||
            wallet.type !== WalletType.Checking ||
            !wallet.lnurlp))
      ) {
        return resp.status(409).json({ error: "Recipient wallet changed" })
      }
      const binding = {
        recipientWalletId: wallet.id,
        presentedWalletId,
        settlementCurrency: wallet.currency,
      }
      if (checkRecipient) return resp.json(binding)
      const lnurlp = wallet.lnurlp
      if (!lnurlp)
        return resp.status(404).json({ error: "No lnurlp found for this wallet" })

      // 2. Decode lnurlp to get invoice callback URL
      const decoded = await Ibex.decodeLnurl({ lnurl: lnurlp })
      if (decoded instanceof Error || !decoded.decodedLnurl)
        return resp.status(500).json({ error: "Couldn't decode users lnurl" })
      const callbackUrl = decoded.decodedLnurl
      if (!callbackUrl)
        return resp.status(500).json({ error: "Failed to decode lnurl callback URL" })

      // The lnurlp is user-controlled (updateExternalWallet only checks the
      // bech32 encoding, not the decoded URL) — every hop is validated before
      // the server fetches it, or this public route is an SSRF oracle into the
      // internal network / cloud metadata.
      const checkedCallbackUrl = await validatePublicHttpUrl(callbackUrl)
      if (checkedCallbackUrl instanceof Error) {
        // This guard is a behaviour change on a live payments path: before it,
        // the fetch was a bare axios.get, so a wallet whose stored lnurlp
        // decodes to plain http (legal until now) starts 502-ing here and
        // returning InvalidLnurlError from lnurlPaymentSend. A logger.warn
        // alone makes the blast radius invisible until users report that their
        // Lightning Address stopped working — so every blocked branch also
        // lands on the span, where the rate is alertable and the reason
        // (scheme / blocked host / private literal / DNS) is queryable.
        recordBlockedLnurlUrl({
          err: checkedCallbackUrl,
          stage: "lnurlp-callback",
          username,
          payeeId,
        })
        logger.warn(
          { err: checkedCallbackUrl, username },
          "LNURL-pay: blocked unsafe callback URL",
        )
        return resp.status(502).json({ error: "Invalid lnurl callback URL" })
      }
      const lnurlResponse = await ssrfFetch(checkedCallbackUrl)
      const receiveMetadata = lnurlResponse.data.metadata
      if (
        scoped &&
        (typeof receiveMetadata !== "string" ||
          Buffer.byteLength(receiveMetadata) > MAX_LNURL_METADATA_BYTES)
      ) {
        return resp.status(502).json({ error: "Invalid recipient invoice metadata" })
      }
      const invoiceAddress = lnurlResponse.data.callback
      const checkedInvoiceAddress = await validatePublicHttpUrl(invoiceAddress)
      if (checkedInvoiceAddress instanceof Error) {
        recordBlockedLnurlUrl({
          err: checkedInvoiceAddress,
          stage: "invoice-callback",
          username,
          payeeId,
        })
        logger.warn(
          { err: checkedInvoiceAddress, username },
          "LNURL-pay: blocked unsafe invoice callback URL",
        )
        return resp.status(502).json({ error: "Invalid lnurl invoice callback URL" })
      }
      // 3. Call original invoice callback URL to generate invoice
      const invoiceResp = await ssrfFetch(checkedInvoiceAddress, {
        params: {
          amount,
          comment: comment || "Zap payment",
        },
      })
      const { pr: bolt11, successAction } = invoiceResp.data
      if (!bolt11) return resp.status(500).json({ error: "Failed to generate invoice" })

      // Extract payment hash from bolt11 (or use library if needed)
      const invoiceHash = extractPaymentHashFromBolt11(bolt11)
      if (!invoiceHash)
        return resp.status(500).json({ error: "Failed to extract payment hash" })

      // 4a. Record the issued hash so LUD-21 verify answers for it (scope
      // guard — see lnurlVerifyHandler). Never blocks invoice delivery.
      try {
        await LnurlInvoiceModel.create({
          invoiceHash: invoiceHash.toLowerCase(),
          accountUsername: username,
        })
      } catch (err) {
        logger.warn(
          { err, hashPrefix: invoiceHash.slice(0, 8) },
          "Failed to record LNURL invoice for verify — verify will 404 for it",
        )
      }

      // 4b. Save zap request in Mongo
      if (requestEvent) {
        const zapRecord = new ZapRequestModel({
          bolt11,
          invoiceHash,
          accountUsername: username,
          nostrJson: JSON.stringify(requestEvent),
          amountMsat: amount,
          createdAt: new Date(),
          fulfilled: false,
        })
        await zapRecord.save()
      }

      // 5. Return LNURL-pay JSON (verify per LUD-21)
      return resp.json({
        pr: bolt11,
        ...(expectedWalletId !== undefined && { ...binding, receiveMetadata }),
        successAction: successAction || null,
        routes: [],
        verify: buildVerifyUrl(invoiceHash),
      })
    } catch (err) {
      // A redirect hop that fails validation surfaces here (the initial URLs
      // are checked above), as does a connect-time rebind refusal — which
      // arrives wrapped in an AxiosError, hence isSsrfBlockedError rather than
      // instanceof. Treat both like the other blocked-URL cases rather than a
      // generic 500 so callers see a consistent upstream failure.
      if (isSsrfBlockedError(err)) {
        recordBlockedLnurlUrl({ err, stage: "redirect-or-connect", payeeId })
        logger.warn({ err, payeeId }, "LNURL-pay: blocked unsafe redirect target")
        return resp.status(502).json({ error: "Invalid lnurl callback URL" })
      }
      logger.error({ err }, "LNURL-pay proxy callback failed")
      return resp.status(500).json({ error: "Internal server error" })
    }
  },
)

router.get(
  paths.verify,
  verifyRateLimit,
  cors({ origin: true, methods: ["GET"] }),
  logRequest,
  lnurlVerifyHandler,
)

// Keep other routes as stubs. These are Ibex webhooks (authenticated), so they
// are IP-restricted; the public GET /pay/lnurl/:username above is not.
router.post(
  paths.invoice,
  webhookRateLimit,
  validateIbexIp,
  authenticate,
  logRequest,
  async (_: Request, resp: Response) => resp.status(200).end(),
)
router.post(
  paths.onchain,
  webhookRateLimit,
  validateIbexIp,
  authenticate,
  logRequest,
  async (_: Request, resp: Response) => resp.status(200).end(),
)

export { paths, router }
