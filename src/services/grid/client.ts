import { BridgeAlert, alertBridge } from "@services/alerts"
import { baseLogger } from "@services/logger"

import { GridApi, GridCardStatusUpdate, GridFundOptions, GridSandboxApi } from "./api"
import {
  GridApiError,
  GridError,
  GridTimeoutError,
  GridUnavailableError,
  GridUnreadableResponseError,
} from "./errors"
import {
  GridAgreement,
  GridAgreementList,
  GridCard,
  GridCardTransaction,
  GridCreateCustomerRequest,
  GridCustomer,
  GridInternalAccount,
  GridKycLink,
  GridPage,
  GridRevealResult,
  GridSimulateResult,
} from "./types"

export type GridClientConfig = Pick<
  GridConfig,
  "baseUrl" | "clientId" | "clientSecret" | "timeoutMs"
>

export type GridLogger = {
  info: (obj: Record<string, unknown>, msg: string) => void
}

export type GridClientDeps = {
  fetch?: typeof fetch
  sleep?: (ms: number) => Promise<void>
  logger?: GridLogger
  alert?: (alert: BridgeAlert) => void
}

// PLAN section 4: GET retried on network error, timeout, 5xx or 429; a POST only when it
// carries an Idempotency-Key; sandbox simulate never. Two retries at most.
type RetryPolicy = "retry" | "never"

type GridRequest = {
  method: "GET" | "POST" | "PATCH"
  path: string
  query?: Record<string, string | number | undefined>
  body?: unknown
  idempotencyKey?: string
  retry: RetryPolicy
  okStatus?: number[]
}

const RETRY_DELAYS_MS = [250, 1000]
const RETRY_AFTER_CAP_MS = 5000
const MAX_RETRIES = 2

const defaultSleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms))

// Ids look like `Card:0193...`; a colon is legal in a path segment, so it stays as is.
const seg = (id: string) => encodeURIComponent(id).replace(/%3A/gi, ":")

const isAbortError = (err: unknown): boolean =>
  err instanceof Error && (err.name === "AbortError" || err.name === "TimeoutError")

const parseRetryAfter = (value: string | null): number | undefined => {
  if (!value) return undefined
  const seconds = Number(value)
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(seconds * 1000, RETRY_AFTER_CAP_MS)
  }
  const at = Date.parse(value)
  if (Number.isNaN(at)) return undefined
  return Math.min(Math.max(at - Date.now(), 0), RETRY_AFTER_CAP_MS)
}

const readErrorBody = (text: string): { code: string; reason: string } => {
  try {
    const parsed: unknown = JSON.parse(text)
    if (typeof parsed === "object" && parsed !== null) {
      const { code, reason } = parsed as Record<string, unknown>
      return {
        code: typeof code === "string" && code ? code : "UNKNOWN",
        reason: typeof reason === "string" ? reason : "",
      }
    }
  } catch {
    // not JSON: fall through
  }
  return { code: "UNKNOWN", reason: "" }
}

type Attempt =
  | { kind: "ok"; status: number; value: unknown }
  | { kind: "http"; status: number; error: GridApiError; retryAfterMs?: number }
  | { kind: "unreadable"; status: number }
  | { kind: "timeout" }
  | { kind: "network" }

export class GridHttpClient implements GridApi, GridSandboxApi {
  private readonly fetchFn: typeof fetch
  private readonly sleep: (ms: number) => Promise<void>
  private readonly logger: GridLogger
  private readonly alert: (alert: BridgeAlert) => void

  constructor(
    private readonly config: GridClientConfig,
    deps: GridClientDeps = {},
  ) {
    this.fetchFn = deps.fetch ?? ((input, init) => fetch(input, init))
    this.sleep = deps.sleep ?? defaultSleep
    this.logger = deps.logger ?? baseLogger.child({ module: "grid-client" })
    this.alert = deps.alert ?? alertBridge
  }

  async getAgreements(): Promise<GridAgreement[] | GridError> {
    const list = await this.request<GridAgreementList>({
      method: "GET",
      path: "/customers/agreements",
      retry: "retry",
    })
    if (list instanceof Error) return list
    if (!Array.isArray(list.data)) return new GridUnreadableResponseError("agreements")
    return list.data
  }

  createCustomer(
    req: GridCreateCustomerRequest,
    idempotencyKey: string,
  ): Promise<GridCustomer | GridError> {
    return this.request<GridCustomer>({
      method: "POST",
      path: "/customers",
      body: req,
      idempotencyKey,
      retry: "retry",
    })
  }

  getCustomer(customerId: string): Promise<GridCustomer | GridError> {
    return this.request<GridCustomer>({
      method: "GET",
      path: `/customers/${seg(customerId)}`,
      retry: "retry",
    })
  }

  // GET /customers?platformCustomerId=: the customers the provider holds under our account id.
  async listCustomersByPlatformId(
    platformCustomerId: string,
  ): Promise<GridPage<GridCustomer> | GridError> {
    const page = await this.request<GridPage<GridCustomer>>({
      method: "GET",
      path: "/customers",
      query: { platformCustomerId },
      retry: "retry",
    })
    if (page instanceof Error) return page
    if (!Array.isArray(page.data)) return new GridUnreadableResponseError("customers")
    return page
  }

  createKycLink(customerId: string): Promise<GridKycLink | GridError> {
    return this.request<GridKycLink>({
      method: "POST",
      path: `/customers/${seg(customerId)}/kyc-link`,
      body: {},
      retry: "never",
    })
  }

  listInternalAccounts({
    customerId,
  }: {
    customerId: string
  }): Promise<GridPage<GridInternalAccount> | GridError> {
    return this.request<GridPage<GridInternalAccount>>({
      method: "GET",
      path: "/customers/internal-accounts",
      query: { customerId },
      retry: "retry",
    })
  }

  createCard(
    { customerId, fundingSource }: { customerId: string; fundingSource: string },
    idempotencyKey: string,
  ): Promise<GridCard | GridError> {
    return this.request<GridCard>({
      method: "POST",
      path: "/cards",
      body: { customerId, form: "VIRTUAL", fundingSource },
      idempotencyKey,
      retry: "retry",
    })
  }

  getCard(cardId: string): Promise<GridCard | GridError> {
    return this.request<GridCard>({
      method: "GET",
      path: `/cards/${seg(cardId)}`,
      retry: "retry",
    })
  }

  listCards({
    customerId,
    limit,
  }: {
    customerId: string
    limit: number
  }): Promise<GridPage<GridCard> | GridError> {
    return this.request<GridPage<GridCard>>({
      method: "GET",
      path: "/cards",
      query: { customerId, limit },
      retry: "retry",
    })
  }

  updateCardStatus(
    cardId: string,
    { status, substatus, reason }: GridCardStatusUpdate,
  ): Promise<GridCard | GridError> {
    return this.request<GridCard>({
      method: "PATCH",
      path: `/cards/${seg(cardId)}`,
      body: { status, substatus, reason },
      retry: "never",
    })
  }

  revealCard(cardId: string): Promise<GridRevealResult | GridError> {
    return this.request<GridRevealResult>({
      method: "POST",
      path: `/cards/${seg(cardId)}/reveal`,
      retry: "never",
    })
  }

  listCardTransactions({
    cardId,
    limit,
    cursor,
  }: {
    cardId: string
    limit: number
    cursor?: string
  }): Promise<GridPage<GridCardTransaction> | GridError> {
    return this.request<GridPage<GridCardTransaction>>({
      method: "GET",
      path: "/transactions",
      query: { cardId, limit, sortOrder: "desc", cursor },
      retry: "retry",
    })
  }

  // `retry: "never"` sends exactly one request: the card load's rail must not post a fund
  // twice, because the sandbox fund call takes no idempotency parameter in the spec.
  fundInternalAccount(
    accountId: string,
    amountCents: number,
    idempotencyKey: string,
    options: GridFundOptions = {},
  ): Promise<GridInternalAccount | GridError> {
    const body: { amount: number; description?: string } = { amount: amountCents }
    if (options.description !== undefined) body.description = options.description
    return this.request<GridInternalAccount>({
      method: "POST",
      path: `/sandbox/internal-accounts/${seg(accountId)}/fund`,
      body,
      idempotencyKey,
      retry: options.retry ?? "retry",
    })
  }

  simulateAuthorization(
    cardId: string,
    {
      amountCents,
      descriptor,
      mcc,
    }: { amountCents: number; descriptor: string; mcc: string },
  ): Promise<GridSimulateResult | GridError> {
    return this.request<GridSimulateResult>({
      method: "POST",
      path: `/sandbox/cards/${seg(cardId)}/simulate/authorization`,
      body: {
        amount: amountCents,
        currency: { code: "USD" },
        merchant: { descriptor, mcc, country: "US" },
      },
      retry: "never",
      okStatus: [202, 200],
    })
  }

  private canRetry(req: GridRequest): boolean {
    if (req.retry === "never") return false
    if (req.method === "GET") return true
    return req.method === "POST" && req.idempotencyKey !== undefined
  }

  private async request<T>(req: GridRequest): Promise<T | GridError> {
    const retryable = this.canRetry(req)
    let attempt: Attempt = { kind: "network" }
    for (let n = 0; n <= MAX_RETRIES; n++) {
      attempt = await this.once(req)
      if (attempt.kind === "ok") return attempt.value as T
      const transient =
        attempt.kind === "timeout" ||
        attempt.kind === "network" ||
        (attempt.kind === "http" && (attempt.status >= 500 || attempt.status === 429))
      if (!retryable || !transient || n === MAX_RETRIES) break
      const delay =
        attempt.kind === "http" && attempt.retryAfterMs !== undefined
          ? attempt.retryAfterMs
          : RETRY_DELAYS_MS[n]
      await this.sleep(delay)
    }
    return this.fail(req, attempt)
  }

  private fail(req: GridRequest, attempt: Attempt): GridError {
    const where = { method: req.method, path: req.path }
    switch (attempt.kind) {
      case "http": {
        const { status } = attempt
        if (status === 401 || status === 403) {
          this.raise("grid-api:auth", "critical", "Grid API refused our credentials", {
            ...where,
            status,
          })
        } else if (status >= 500) {
          this.raise("grid-api:5xx", "warning", "Grid API server error", {
            ...where,
            status,
            gridCode: attempt.error.code,
          })
        }
        return attempt.error
      }
      case "timeout":
        this.raise("grid-api:timeout", "warning", "Grid API timed out", where)
        return new GridTimeoutError(`Grid API timed out on ${req.method} ${req.path}`)
      case "unreadable":
        return new GridUnreadableResponseError(
          `Grid API returned an unreadable ${attempt.status} body on ${req.method} ${req.path}`,
          attempt.status,
        )
      case "network":
      case "ok":
        return new GridUnavailableError(
          `Grid API unreachable on ${req.method} ${req.path}`,
        )
    }
  }

  private raise(
    dedupKey: string,
    severity: BridgeAlert["severity"],
    title: string,
    context: Record<string, unknown>,
  ) {
    this.alert({ dedupKey, source: "grid-api", severity, title, context })
  }

  private async once(req: GridRequest): Promise<Attempt> {
    const url = new URL(this.config.baseUrl.replace(/\/+$/, "") + req.path)
    for (const [k, v] of Object.entries(req.query ?? {})) {
      if (v !== undefined) url.searchParams.set(k, String(v))
    }
    const headers: Record<string, string> = {
      Authorization: `Basic ${Buffer.from(
        `${this.config.clientId}:${this.config.clientSecret}`,
      ).toString("base64")}`,
      Accept: "application/json",
    }
    if (req.body !== undefined) headers["Content-Type"] = "application/json"
    if (req.idempotencyKey !== undefined) headers["Idempotency-Key"] = req.idempotencyKey

    const started = Date.now()
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.config.timeoutMs)
    let status: number | undefined
    let gridCode: string | undefined
    try {
      const response = await this.fetchFn(url.toString(), {
        method: req.method,
        headers,
        body: req.body === undefined ? undefined : JSON.stringify(req.body),
        signal: controller.signal,
      })
      status = response.status
      const text = await response.text()
      const ok = req.okStatus ?? [200, 201]
      if (ok.includes(response.status)) {
        try {
          return { kind: "ok", status: response.status, value: JSON.parse(text) }
        } catch {
          return { kind: "unreadable", status: response.status }
        }
      }
      const { code, reason } = readErrorBody(text)
      gridCode = code
      return {
        kind: "http",
        status: response.status,
        error: new GridApiError({ status: response.status, code, reason }),
        retryAfterMs: parseRetryAfter(response.headers.get("retry-after")),
      }
    } catch (err) {
      return isAbortError(err) ? { kind: "timeout" } : { kind: "network" }
    } finally {
      clearTimeout(timer)
      this.logger.info(
        {
          method: req.method,
          path: req.path,
          status,
          gridCode,
          durationMs: Date.now() - started,
        },
        "grid api call",
      )
    }
  }
}
