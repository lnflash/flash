/**
 * Bridge.xyz API Client
 * Ported from bridge-mcp and extended with Tron/USDT support
 */

import crypto from "crypto"

import { BridgeConfig } from "@config"

import {
  BridgeCustomerId,
  BridgeExternalAccountId,
  BridgeTransferId,
  BridgeVirtualAccountId,
} from "@domain/primitives/bridge"
import { alertBridge, generateDedupKey } from "@services/alerts"

import {
  BridgeApiError,
  BridgeError,
  BridgeTimeoutError,
  BridgeUnexpectedResponseError,
  BridgeUnreadableResponseError,
} from "./errors"

// The JSON body of a response, or null when it has none (a 204, or a success
// with no bytes). Throws when the body cannot be read (the request was aborted
// or the connection dropped) or is not JSON.
const readJsonBody = async (response: Response): Promise<unknown> => {
  if (response.status === 204) return null
  const text = await response.text()
  if (text.trim() === "") return null
  return JSON.parse(text)
}

// By name, not class: fetch rejects with a DOMException, which is not an
// instance of every realm's Error (e.g. under jest).
const isAbortError = (err: unknown): boolean =>
  typeof err === "object" &&
  err !== null &&
  (err as { name?: unknown }).name === "AbortError"

// ============ Request/Response Types ============

export interface CreateIndividualCustomerRequest {
  type: "individual"
  first_name: string
  last_name: string
  email: string
  phone?: string
  residential_address?: {
    street_line_1: string
    street_line_2?: string
    city: string
    subdivision?: string
    postal_code: string
    country: string
  }
  birth_date?: string
  signed_agreement_id?: string
}

export interface CreateBusinessCustomerRequest {
  type: "business"
  business_name: string
  email: string
  phone?: string
  residential_address?: {
    street_line_1: string
    street_line_2?: string
    city: string
    subdivision?: string
    postal_code: string
    country: string
  }
  signed_agreement_id?: string
}

export type CreateCustomerRequest =
  | CreateIndividualCustomerRequest
  | CreateBusinessCustomerRequest

export interface Customer {
  id: string
  type: "individual" | "business"
  status?:
    | "active"
    | "awaiting_questionnaire"
    | "rejected"
    | "paused"
    | "under_review"
    | "offboarded"
    | "awaiting_ubo"
    | "incomplete"
    | "not_started"
    // New deposits are returned to the sender automatically.
    | "deposits_restricted"
  has_accepted_terms_of_service?: string
  created_at: string
  updated_at: string
  first_name?: string
  last_name?: string
  email?: string
  business_name?: string
  // Per-product approval state (e.g. "base", "sepa"); snapshotted onto the
  // ID Verification record when Bridge KYC is the identity source.
  endorsements?: CustomerEndorsement[]
  // `reason` may be shown to the customer, `developer_reason` may not. Bridge
  // sends `created_at` as null, so it can't tell an old rejection from a new one.
  rejection_reasons?: Array<{
    reason?: string | null
    developer_reason?: string | null
    created_at?: string | null
  }>
}

export interface CustomerEndorsement {
  name: string
  status: string
  requirements?: unknown
}

export interface KycLink {
  kyc_link: string
  tos_link: string
  customer_id: string
}

// Extended payment rails to include Tron
export type PaymentRail =
  | "ach"
  | "wire"
  | "ach_push"
  | "ach_same_day"
  | "arbitrum"
  | "avalanche_c_chain"
  | "base"
  | "bre_b"
  | "co_bank_transfer"
  | "celo"
  | "ethereum"
  | "faster_payments"
  | "optimism"
  | "pix"
  | "polygon"
  | "sepa"
  | "solana"
  | "spei"
  | "stellar"
  | "swift"
  | "tempo"
  | "tron"

export type VirtualAccountDestinationPaymentRail =
  | "arbitrum"
  | "avalanche_c_chain"
  | "base"
  | "celo"
  | "ethereum"
  | "optimism"
  | "polygon"
  | "solana"
  | "stellar"
  | "tempo"
  | "tron"

export type SourceCurrency = "usd" | "eur" | "mxn" | "brl" | "gbp" | "cop"

// Extended currencies to include USDT
export type Currency = "usdb" | "usdt" | "dai" | "pyusd" | "usdc" | "eurc"

// Bridge's per-account fee settings (beta, enabled by Bridge on request).
// Cannot be sent together with developer_fee_percent; sending it clears that.
export interface VirtualAccountFeeConfig {
  source: {
    fee_percent?: string
    fee_amount?: string
    minimum_fee?: string
    maximum_fee?: string
  }
}

export interface CreateVirtualAccountRequest {
  developer_fee_percent?: string
  fee_config?: VirtualAccountFeeConfig
  source: {
    currency: SourceCurrency
  }
  destination: {
    currency: Currency
    payment_rail: VirtualAccountDestinationPaymentRail
    address?: string
    blockchain_memo?: string
    bridge_wallet_id?: string
  }
}

export interface CreateExternalAccountRequest {
  account_owner_name: string
  address: {
    street_line_1: string
    city: string
    country: string
    state?: string
    postal_code?: string
  }
  account_type: string | "us" | "iban" | "unknown" | "clabe" | "pix" | "gb"
  currency: "usd" | "gbp" | "brl" | "eur" | string
  account: {
    account_number: string
    routing_number: string
    checking_or_savings?: "checking" | "savings"
  }
  bank_name?: string
}

export interface VirtualAccount {
  id: string
  status: string
  customer_id: string
  developer_fee_percent?: string
  source_deposit_instructions: {
    currency: string
    payment_rails: string[]
    bank_name: string
    bank_beneficiary_address: string
    bank_beneficiary_name: string
    bank_account_number: string
    bank_routing_number: string
  }
  destination: {
    currency: string
    payment_rail: string
    address?: string
    blockchain_memo?: string
    bridge_wallet_id?: string
  }
  created_at: string
}

export interface ExternalAccount {
  id: string
  customer_id: string
  account_owner_name: string
  account_type: string
  currency: string
  bank_name?: string
  account_number_last_4?: string
  last_4?: string
  routing_number?: string
  iban?: string
  active?: boolean
  created_at: string
}

export interface ExternalAccountLinkUrl {
  /** @deprecated Prefer Plaid Link SDK flow via createPlaidLinkRequest. */
  link_url: string
  /** @deprecated Prefer Plaid Link SDK flow via createPlaidLinkRequest. */
  expires_at: string
}

export interface PlaidLinkRequest {
  link_token: string
  link_token_expires_at: string
  callback_url: string
}

export interface PlaidExchangePublicTokenResponse {
  message: string
}

export interface ListResponse<T> {
  data: T[]
  has_more: boolean
  cursor?: string
}

export type TrasfertSourceCurrency =
  | "brl"
  | "cop"
  | "dai"
  | "eur"
  | "eurc"
  | "gbp"
  | "mxn"
  | "pyusd"
  | "usd"
  | "usdb"
  | "usdc"
  | "usdt"
export interface CreateTransferRequest {
  amount?: string
  currency?: string
  on_behalf_of: string
  developer_fee?: string
  developer_fee_percent?: string
  source: {
    payment_rail: PaymentRail | "bridge_wallet"
    currency: TrasfertSourceCurrency
    from_address?: string
    external_account_id?: string
    bridge_wallet_id?: string
  }
  destination: {
    payment_rail: PaymentRail | "bridge_wallet" | "ach"
    currency: string
    to_address?: string
    external_account_id?: string
    bridge_wallet_id?: string
    wire_message?: string
  }
  dry_run?: boolean
  features?: {
    flexible_amount?: boolean
    static_template?: boolean
    allow_any_from_address?: boolean
  }
}

export interface Transfer {
  id: string
  client_reference_id?: string
  amount: string
  currency: string
  on_behalf_of: string
  developer_fee?: string
  source: {
    payment_rail: string
    currency: string
    from_address?: string
    external_account_id?: string
    bridge_wallet_id?: string
  }
  destination: {
    payment_rail: string
    currency: string
    to_address?: string
    external_account_id?: string
    bridge_wallet_id?: string
  }
  state: string
  source_deposit_instructions?: {
    payment_rail: string
    currency: string
    amount?: string
    bank_name?: string
    bank_address?: string
    bank_account_number?: string
    bank_routing_number?: string
    to_address?: string
  }
  receipt?: {
    initial_amount: string
    developer_fee: string
    exchange_fee: string
    subtotal_amount: string
    gas_fee?: string
    final_amount?: string
    exchange_rate?: string
    source_tx_hash?: string
    destination_tx_hash?: string
    remaining_prefunded_balance?: string
    url?: string
  }
  created_at: string
  updated_at: string
}

export interface BridgeInitiateKyc {
  email: string
  type: "individual" | "business"
  full_name?: string
}

export type BridgeWebhookEventType =
  | "kyc"
  | "transfer"
  | "virtual_account"
  | "external_account"

export interface BridgeWebhookEvent {
  id: string
  event_type: string
  payload: unknown
  created_at: string
}

export interface ListEventsParams {
  event_type?: string
  after?: string
  page_size?: number
}

type WebhookEventsApiResponse = {
  data: Array<{
    event_id?: string
    event_type?: string
    event_created_at?: string
    event_object?: unknown
    id?: string
    created_at?: string
    payload?: unknown
  }>
  count?: number
  has_more?: boolean
  cursor?: string
}

// A sender-bank recall of a fiat deposit. Bridge sends no webhook for these;
// they must be polled. https://apidocs.bridge.xyz/api-reference/funds-requests/get-all-funds-requests
export interface FundsRequest {
  id: string
  deposit_id?: string
  customer_id?: string
  amount?: string
  currency?: string
  payment_rail?: string
  fraud?: boolean
  notice_date?: string // YYYY-MM-DD
  imad?: string
  trace_number?: string
  bank_transaction_id?: string
  created_at?: string
  deposit_created_at?: string
}

export interface ListFundsRequestsParams {
  limit?: number // 1..100, Bridge default 10
  // Funds request id; returns the page of OLDER requests (list is newest first)
  startingAfter?: string
  customerId?: string
  fraud?: boolean
  noticeDateStartingOn?: string // YYYY-MM-DD, inclusive
  noticeDateEndingOn?: string // YYYY-MM-DD, inclusive
}

export interface ListFundsRequestsResponse {
  count: number
  data: FundsRequest[]
}

export interface ListCustomersParams {
  limit?: number // 1..100, Bridge default 10
  // Customer id; returns the page of OLDER customers (list is newest first)
  startingAfter?: string
}

export interface ListCustomersResponse {
  count: number
  data: Customer[]
}

// A list page's `data`. A page without an array is a failed read, never an
// empty page: callers page until a short page, so an empty one ends the list.
const listData = <T>(response: { data?: unknown } | null, endpoint: string): T[] => {
  if (Array.isArray(response?.data)) return response.data as T[]
  throw new BridgeUnexpectedResponseError(`${endpoint} returned no data array`)
}

// ============ Bridge Client ============

export class BridgeClient {
  private apiKey: string
  private baseUrl: string

  constructor() {
    this.apiKey = BridgeConfig.apiKey
    this.baseUrl = BridgeConfig.baseUrl || "https://api.sandbox.bridge.xyz/v0"
  }

  private async request<T>(
    method: string,
    path: string,
    body?: unknown,
    // undefined → auto-generate; null → endpoint does not accept the header
    idempotencyKey?: string | null,
  ): Promise<T> {
    const url = `${this.baseUrl}${path}`
    const headers: Record<string, string> = {
      "Api-Key": this.apiKey,
      "Content-Type": "application/json",
    }

    // Bridge rejects Idempotency-Key on GET and DELETE endpoints, and on a
    // handful of POST resources that disable it explicitly (callers pass
    // null for those — see exchangePlaidPublicToken).
    if (!["GET", "DELETE"].includes(method.toUpperCase()) && idempotencyKey !== null) {
      if (idempotencyKey) {
        headers["Idempotency-Key"] = idempotencyKey
      } else {
        headers["Idempotency-Key"] = crypto.randomUUID()
      }
    }

    const timeoutMs = BridgeConfig.timeoutMs ?? 15_000
    const controller = new AbortController()
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs)
    const timedOut = (): BridgeTimeoutError => {
      alertBridge({
        dedupKey: generateDedupKey.bridgeApiTimeout(),
        source: "bridge-api",
        severity: "critical",
        title: `Bridge API timeout on ${method} ${path}`,
        context: { method, path, timeoutMs },
      })
      return new BridgeTimeoutError()
    }

    try {
      const response = await fetch(url, {
        method,
        headers,
        body: body ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      })

      if (!response.ok) {
        // An error body is context only: when it cannot be read, the error
        // still carries the status.
        const errorBody = await readJsonBody(response).catch(() => null)
        // Only 5xx indicates a Bridge-side outage; 4xx are normal API rejections.
        if (response.status >= 500) {
          alertBridge({
            dedupKey: generateDedupKey.bridgeApi5xx(),
            source: "bridge-api",
            severity: "critical",
            title: `Bridge API ${response.status} on ${method} ${path}`,
            detail: response.statusText,
            context: { method, path, status: response.status },
          })
        }
        throw new BridgeApiError(
          `Bridge API error: ${response.status} ${response.statusText}`,
          response.status,
          errorBody,
        )
      }

      // The timeout also covers reading the body, so it can abort part way
      // through a large page. A success whose body cannot be read is a failed
      // request, never an empty result: returning null here once let a 0
      // customer page pass as a complete list (ENG-889).
      let data: unknown
      try {
        data = await readJsonBody(response)
      } catch (err) {
        if (controller.signal.aborted || isAbortError(err)) throw timedOut()
        alertBridge({
          dedupKey: generateDedupKey.bridgeApiUnreadableBody(),
          source: "bridge-api",
          severity: "critical",
          title: `Bridge API returned an unreadable ${response.status} body on ${method} ${path}`,
          detail: err instanceof Error ? err.message : String(err),
          context: { method, path, status: response.status },
        })
        throw new BridgeUnreadableResponseError(response.status, err)
      }
      return data as T
    } catch (err) {
      if (err instanceof BridgeError) throw err
      if (isAbortError(err)) throw timedOut()
      // Network/connectivity failures (5xx and unreadable bodies already
      // alerted above).
      alertBridge({
        dedupKey: generateDedupKey.bridgeApiNetwork(),
        source: "bridge-api",
        severity: "critical",
        title: `Bridge API request failed on ${method} ${path}`,
        detail: err instanceof Error ? err.message : String(err),
        context: { method, path },
      })
      throw err
    } finally {
      clearTimeout(timeoutId)
    }
  }

  // ============ Customers ============

  async createCustomer(
    data: CreateCustomerRequest,
    idempotencyKey?: string,
  ): Promise<Customer> {
    return this.request<Customer>("POST", "/customers", data, idempotencyKey)
  }

  async getCustomer(customerId: BridgeCustomerId): Promise<Customer> {
    return this.request<Customer>("GET", `/customers/${customerId}`)
  }

  // One page, newest first by creation time. Like funds requests there is no
  // has_more: a page shorter than `limit` is the last one, and `startingAfter`
  // (the last id seen) fetches the next.
  // https://apidocs.bridge.xyz/api-reference/customers/get-all-customers
  async listCustomers(params: ListCustomersParams = {}): Promise<ListCustomersResponse> {
    const queryParams = new URLSearchParams()
    if (params.limit) queryParams.append("limit", params.limit.toString())
    if (params.startingAfter) queryParams.append("starting_after", params.startingAfter)
    const suffix = queryParams.toString() ? `?${queryParams.toString()}` : ""

    const response = await this.request<Partial<ListCustomersResponse> | null>(
      "GET",
      `/customers${suffix}`,
    )
    const data = listData<Customer>(response, "GET /customers")
    return { count: response?.count ?? data.length, data }
  }

  // ============ KYC ============

  async createKycLink(
    request: BridgeInitiateKyc,
    idempotencyKey?: string,
  ): Promise<KycLink> {
    return this.request<KycLink>("POST", "/kyc_links", request, idempotencyKey)
  }

  async getKycLatestLink(customerId: BridgeCustomerId): Promise<KycLink> {
    return this.request<KycLink>("GET", `/customers/${customerId}/kyc_links/latest`)
  }

  // ============ Virtual Accounts ============

  async createVirtualAccount(
    customerId: BridgeCustomerId,
    data: CreateVirtualAccountRequest,
    idempotencyKey?: string,
  ): Promise<VirtualAccount> {
    return this.request<VirtualAccount>(
      "POST",
      `/customers/${customerId}/virtual_accounts`,
      data,
      idempotencyKey,
    )
  }

  async updateVirtualAccountFees(
    customerId: BridgeCustomerId,
    virtualAccountId: BridgeVirtualAccountId,
    fees: { developer_fee_percent: string } | { fee_config: VirtualAccountFeeConfig },
  ): Promise<VirtualAccount> {
    return this.request<VirtualAccount>(
      "PUT",
      `/customers/${customerId}/virtual_accounts/${virtualAccountId}`,
      fees,
      // Bridge documents Idempotency-Key for POST only; a PUT is idempotent
      // by itself, so send none.
      null,
    )
  }

  async getVirtualAccount(
    customerId: BridgeCustomerId,
    virtualAccountId: BridgeVirtualAccountId,
    idempotencyKey?: string,
  ): Promise<VirtualAccount> {
    return this.request<VirtualAccount>(
      "GET",
      `/customers/${customerId}/virtual_accounts/${virtualAccountId}`,
      undefined,
      idempotencyKey,
    )
  }

  async getVirtualAccountByCustomerId(
    customerId: BridgeCustomerId,
  ): Promise<VirtualAccount[]> {
    const response = await this.request<{ data: VirtualAccount[] }>(
      "GET",
      `/customers/${customerId}/virtual_accounts`,
    )

    return response.data as VirtualAccount[]
  }
  // ============ External Accounts ============

  async createExternalAccount(
    customerId: BridgeCustomerId,
    data: CreateExternalAccountRequest,
    idempotencyKey: string,
  ): Promise<ExternalAccount> {
    return this.request<ExternalAccount>(
      "POST",
      `/customers/${customerId}/external_accounts`,
      data,
      idempotencyKey,
    )
  }

  /**
   * @deprecated Use {@link createPlaidLinkRequest} + {@link exchangePlaidPublicToken}
   * (Plaid Link SDK). Hosted `/external_accounts/link` is the legacy Bridge UI path.
   */
  async getExternalAccountLinkUrl(
    customerId: BridgeCustomerId,
  ): Promise<ExternalAccountLinkUrl> {
    return this.request<ExternalAccountLinkUrl>(
      "POST",
      `/customers/${customerId}/external_accounts/link`,
    )
  }

  // ============ Plaid Link ============

  async createPlaidLinkRequest(customerId: BridgeCustomerId): Promise<PlaidLinkRequest> {
    // request() generates a fresh Idempotency-Key per call, so consecutive
    // calls mint distinct one-time link tokens.
    return this.request<PlaidLinkRequest>(
      "POST",
      `/customers/${customerId}/plaid_link_requests`,
    )
  }

  async exchangePlaidPublicToken(
    linkToken: string,
    publicToken: string,
  ): Promise<PlaidExchangePublicTokenResponse> {
    // Bridge explicitly disables Idempotency-Key on this resource (the
    // exchange is already idempotent per link token) and 400s when the
    // header is present: "Cannot set Idempotency-Key on this request".
    return this.request<PlaidExchangePublicTokenResponse>(
      "POST",
      `/plaid_exchange_public_token/${encodeURIComponent(linkToken)}`,
      { public_token: publicToken },
      null,
    )
  }

  async listExternalAccounts(
    customerId: BridgeCustomerId,
  ): Promise<ListResponse<ExternalAccount>> {
    return this.request<ListResponse<ExternalAccount>>(
      "GET",
      `/customers/${customerId}/external_accounts`,
    )
  }

  async deleteExternalAccount(
    customerId: BridgeCustomerId,
    externalAccountId: BridgeExternalAccountId,
  ): Promise<ExternalAccount> {
    return this.request<ExternalAccount>(
      "DELETE",
      `/customers/${customerId}/external_accounts/${externalAccountId}`,
    )
  }

  // ============ Transfers ============

  async createTransfer(
    customerId: BridgeCustomerId,
    data: CreateTransferRequest,
    idempotencyKey?: string,
  ): Promise<Transfer> {
    // Note: Bridge API expects on_behalf_of in the body, not in the path
    const bodyWithCustomer = {
      ...data,
      on_behalf_of: customerId,
    }
    return this.request<Transfer>("POST", "/transfers", bodyWithCustomer, idempotencyKey)
  }

  async getTransfer(transferId: BridgeTransferId): Promise<Transfer> {
    // Note: Bridge API uses /transfers/{id} not /customers/{id}/transfers/{id}
    return this.request<Transfer>("GET", `/transfers/${transferId}`)
  }

  async deleteTransfer(transferId: BridgeTransferId): Promise<Transfer> {
    return this.request<Transfer>("DELETE", `/transfers/${transferId}`)
  }

  // ============ Funds Requests ============

  // One page, newest first. There is no has_more: a page shorter than `limit`
  // is the last one, and `startingAfter` (the last id seen) fetches the next.
  async listFundsRequests(
    params: ListFundsRequestsParams = {},
  ): Promise<ListFundsRequestsResponse> {
    const queryParams = new URLSearchParams()
    if (params.limit) queryParams.append("limit", params.limit.toString())
    if (params.startingAfter) queryParams.append("starting_after", params.startingAfter)
    if (params.customerId) queryParams.append("customer_id", params.customerId)
    if (params.fraud !== undefined) queryParams.append("fraud", String(params.fraud))
    if (params.noticeDateStartingOn) {
      queryParams.append("notice_date_starting_on", params.noticeDateStartingOn)
    }
    if (params.noticeDateEndingOn) {
      queryParams.append("notice_date_ending_on", params.noticeDateEndingOn)
    }
    const suffix = queryParams.toString() ? `?${queryParams.toString()}` : ""

    const response = await this.request<Partial<ListFundsRequestsResponse> | null>(
      "GET",
      `/funds_requests${suffix}`,
    )
    const data = listData<FundsRequest>(response, "GET /funds_requests")
    return { count: response?.count ?? data.length, data }
  }

  // ============ List Events ============

  async listEvents(params?: ListEventsParams): Promise<ListResponse<BridgeWebhookEvent>> {
    const queryParams = new URLSearchParams()

    // Bridge webhook events endpoint uses cursor pagination via starting_after.
    if (params?.after) queryParams.append("starting_after", params.after)
    if (params?.page_size) queryParams.append("limit", params.page_size.toString())
    // Preserve call-site compatibility: derive category from event_type when possible.
    if (params?.event_type) {
      const category = params.event_type.split(".")[0]
      if (category) queryParams.append("category", category)
    }

    const suffix = queryParams.toString() ? `?${queryParams.toString()}` : ""

    const response = await this.request<WebhookEventsApiResponse>(
      "GET",
      `/webhook_events${suffix}`,
    )

    const mappedData: BridgeWebhookEvent[] = (response.data ?? []).map((event) => ({
      id: event.event_id ?? event.id ?? "",
      event_type: event.event_type ?? "",
      created_at: event.event_created_at ?? event.created_at ?? "",
      payload: event.event_object ?? event.payload ?? {},
    }))

    // Keep legacy ListResponse shape for existing callers.
    const limit = params?.page_size ?? 100
    const hasMoreFromCount = typeof response.count === "number" && response.count >= limit
    const hasMore = response.has_more ?? hasMoreFromCount
    const cursor = response.cursor ?? mappedData[mappedData.length - 1]?.id

    return {
      data: mappedData,
      has_more: Boolean(hasMore && cursor),
      cursor,
    }
  }
}

export default new BridgeClient()

export async function* listAllEvents(
  params?: Omit<ListEventsParams, "after"> & { start?: string; end?: string },
): AsyncGenerator<BridgeWebhookEvent> {
  const client = new BridgeClient()
  const startMs = params?.start ? new Date(params.start).getTime() : -Infinity
  const endMs = params?.end ? new Date(params.end).getTime() : Infinity

  // Strip start/end: Bridge /webhook_events only supports cursor params; filter locally.
  const apiParams = { ...(params ?? {}) }
  delete apiParams.start
  delete apiParams.end

  let cursor: string | undefined
  do {
    const page = await client.listEvents({ ...apiParams, after: cursor, page_size: 100 })

    for (const event of page.data) {
      const eventMs = new Date(event.created_at).getTime()
      if (eventMs >= startMs && eventMs <= endMs) {
        yield event
      }
    }

    cursor = page.has_more ? page.cursor : undefined
  } while (cursor)
}
