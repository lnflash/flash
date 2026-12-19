import ValidOffer from "@app/offers/ValidOffer"
import { FrappeConfig } from "@config"
import { JMDAmount, USDTAmount, Validated } from "@domain/shared"
import { baseLogger } from "@services/logger"
import { RECALL_NOTE_PREFIX } from "@services/bridge/deposit-states"
import { recordExceptionInCurrentSpan } from "@services/tracing"
import axios, { isAxiosError } from "axios"

import {
  BankAccountCreateError,
  BankAccountDeleteError,
  BankAccountDuplicateNumberError,
  BankAccountNotOwnedError,
  BankAccountQueryError,
  BankAccountSetDefaultError,
  BankAccountUpdateError,
  BankAccountUpdateRequestCreateError,
  BankAccountUpdateRequestQueryError,
  BankAccountUpgradeRequiredError,
  BankAccountValidationError,
  BankAccountValidationReason,
  BanksQueryError,
  BridgeDepositHistoryQueryError,
  BridgeTransferRequestUpsertError,
  CashoutDraftError,
  CashoutSubmitError,
  ExchangeRateQueryError,
  FeeDiscountQueryError,
  AllowedCountryQueryError,
  FygaroSettingsQueryError,
  ReferralSettingsQueryError,
  ReferralPayoutAllowlistQueryError,
  FygaroTopupHistoryQueryError,
  IdVerificationCreateError,
  IdVerificationQueryError,
  IdVerificationUpdateError,
  DecisionReasonQueryError,
  JournalEntryDeleteError,
  SetDocTypeValueError,
  UpgradeRequestCreateError,
  UpgradeRequestQueryError,
} from "./errors"
import { AccountUpgradeRequest, RequestStatus } from "./models/AccountUpgradeRequest"
import {
  DecisionReasonDoc,
  ErpNextIdVerificationDoc,
  ErpNextIdVerificationEvidenceRow,
  IdVerification,
  IdVerificationSummary,
  fromFrappeDatetime,
} from "./models/IdVerification"
import { Bank } from "./models/Bank"
import { BankAccount } from "./models/BankAccount"
import {
  BankAccountUpdateRequest,
  ErpNextBankAccountUpdateRequestData,
} from "./models/BankAccountUpdateRequest"
import {
  BridgeTransferRequest,
  BridgeTransferRequestStatus,
  BridgeTransferRequestTransactionType,
  EMAIL_ATTRIBUTION_SOURCE_SYSTEM,
  toFrappeDatetime,
  type FygaroTopupWindow,
} from "./models/BridgeTransferRequest"
import { Filter } from "./SearchFilters"

export type AccountUpgradeRequestFilters = { username?: Filter; status?: Filter }
type ErpNextFilter = [string, string, string, string[]]
export const toJson = (filters: AccountUpgradeRequestFilters): string => {
  const erpNextFilters = Object.entries(filters)
    .filter((entry): entry is [string, Filter] => entry[1] !== undefined)
    .map(
      ([key, filter]) =>
        [
          AccountUpgradeRequest.doctype,
          key,
          filter.operator,
          filter.value,
        ] as ErpNextFilter,
    )
  return JSON.stringify(erpNextFilters)
}

export type CashoutId = string & { readonly brand: unique symbol }

export type CreateBankAccountArgs = {
  erpParty: string
  bankName: string
  accountNumber: string
  accountType: string
  currency: string
  bankBranch?: string
  accountName?: string
  setDefault?: boolean
}

export type UpdateBankAccountArgs = Omit<CreateBankAccountArgs, "setDefault"> & {
  bankAccountId: string
}

export type DeleteBankAccountResult = {
  bankAccountId: string
  // Exactly one of these is true: hard-deleted, or soft-deleted (disabled=1)
  // because ERPNext still has documents linked to the account.
  deleted: boolean
  disabled: boolean
  // The account ERPNext promoted to default when the deleted one was default.
  newDefault: string | null
}

export type BankAccountWriteError =
  | BankAccountCreateError
  | BankAccountUpdateError
  | BankAccountDeleteError
  | BankAccountSetDefaultError
  | BankAccountDuplicateNumberError
  | BankAccountNotOwnedError
  | BankAccountValidationError
  | BankAccountUpgradeRequiredError

const last4 = (accountNumber: string): string => accountNumber.slice(-4)

// frappe.throw() reports its text in `_server_messages`: a JSON array of JSON
// strings, each `{ message, ... }`. Falls back to the `exception` line
// ("frappe.exceptions.ValidationError: <text>").
const frappeServerMessage = (responseData: unknown): string => {
  if (!responseData || typeof responseData !== "object") return ""
  const data = responseData as { _server_messages?: unknown; exception?: unknown }
  if (typeof data._server_messages === "string") {
    try {
      const messages = (JSON.parse(data._server_messages) as string[])
        .map((raw) => {
          const parsed = JSON.parse(raw)
          return typeof parsed?.message === "string" ? parsed.message : ""
        })
        .filter(Boolean)
      if (messages.length) return messages.join(" ")
    } catch {
      // Not the documented shape — fall through to the exception line.
    }
  }
  if (typeof data.exception === "string") {
    return data.exception.replace(/^[\w.]+:\s*/, "")
  }
  return ""
}

// Decision state of an Account Upgrade Request, as the retention job needs
// it. `decidedAt` is the doc's `reviewed_at` when the ERPNext side records
// one, else its `modified` timestamp (the last status change).
export type UpgradeRequestDecision = {
  name: string
  username: string
  status: string
  decidedAt?: Date
}

// Topup rows are written by two independent webhook streams (Bridge deposit
// events and the IBEX crypto receive). Statuses must only ever move forward —
// a Bridge retry of an early deposit event must not stomp a row that has
// already been promoted past it.
const BRIDGE_TRANSFER_STATUS_RANK: Record<string, number> = {
  [BridgeTransferRequestStatus.Pending]: 0,
  [BridgeTransferRequestStatus.FiatReceived]: 1,
  [BridgeTransferRequestStatus.Settled]: 2,
  [BridgeTransferRequestStatus.Completed]: 3,
  [BridgeTransferRequestStatus.Failed]: 4,
}

const mergeSourceSystemsSeen = (
  existing?: string,
  incoming?: string,
): string | undefined => {
  const merged = [
    ...new Set(
      [...(existing?.split(",") ?? []), ...(incoming?.split(",") ?? [])]
        .map((system) => system.trim())
        .filter(Boolean),
    ),
  ]
  return merged.length ? merged.join(",") : undefined
}

// Whether a Bridge Transfer Request row's account_id came from the unverified
// payer-email fallback. `source_systems_seen` is a comma-joined list, so match
// on exact members rather than a substring. A null/absent value means "not
// email-attributed" — which counts the row, i.e. fails CLOSED for the daily cap.
const isEmailAttributedRow = (sourceSystemsSeen?: string | null): boolean =>
  (sourceSystemsSeen ?? "")
    .split(",")
    .some((system) => system.trim() === EMAIL_ATTRIBUTION_SOURCE_SYSTEM)

// Remove one member from a comma-joined source_systems_seen list, normalizing
// like mergeSourceSystemsSeen so the two round-trip identically.
const dropSourceSystem = (
  sourceSystemsSeen: string | undefined,
  system: string,
): string | undefined => {
  const kept = (sourceSystemsSeen ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s && s !== system)
  return kept.length ? kept.join(",") : undefined
}

// A Bridge deposit audit row as the cash-out risk signals read it (ENG-889).
// Frappe returns null for unset fields and numbers or numeric strings for
// amounts.
export type BridgeDepositRiskRow = {
  request_id?: string | null
  status?: string | null
  amount?: number | string | null
  currency?: string | null
  last_seen_at?: string | null
  raw_payload_json?: string | null
}

export type BridgeTransferRequestDoc = {
  name: string
  status?: string
  source_systems_seen?: string
  account_id?: string
  wallet_id?: string
  // The NET that was actually credited, in dollars, as Frappe returns it
  // (number or numeric string). Read back so a delivery that only CONFIRMS an
  // earlier credit can still say how much reached the wallet — the confirming
  // path has no fee breakdown of its own, and a confirmation that knows less
  // than the original leaves the app showing a credited top-up with no amount.
  final_amount?: number | string
  // Read so a recall note can be appended to, not written over, a reason the
  // row already carries (a refund, an earlier recall).
  failure_reason?: string | null
}

// A captured-but-uncredited Fygaro top-up row as the stranded-credit sweep
// reads it. `account_id` is the Mongo account id the webhook attributed from
// customReference; `amount` is the GROSS the card was charged (dollars, as
// Frappe returns it); `raw_payload_json` is the original webhook body so a
// retry can promote the row with the same payload the first delivery wrote.
export type UncreditedFygaroTopupRow = {
  name: string
  request_id: string
  account_id?: string | null
  amount?: number | string | null
  currency?: string | null
  failure_reason?: string | null
  source_systems_seen?: string | null
  raw_payload_json?: string | null
  last_seen_at?: string | null
}

export type AgedOutUncreditedFygaroTopups = {
  count: number
  // The longest-waiting aged-out row, for the page. Absent when count is 0.
  oldestRequestId?: string
  oldestLastSeenAt?: string
  // The aged-out request_ids, oldest first, capped at
  // AGED_OUT_REQUEST_IDS_LIMIT so the page can tell "credit by hand" rows from
  // "already credited, promote by hand" rows (the sweep reads the Redis
  // credited marker per id). `count` is the full number; when it exceeds
  // `requestIds.length` the remainder is unverified.
  requestIds: string[]
  // The same capped rows with their `last_seen_at` (UTC, as stored), so the
  // sweep can tell a row older than the credited marker's TTL — where a
  // missing marker proves nothing — from one whose marker is authoritative.
  agedOutRows: { requestId: string; lastSeenAt?: string }[]
}

// How many aged-out request_ids the count returns for the sweep to verify
// against the credited marker. Bounded so a runaway backlog cannot turn one
// page into hundreds of Redis reads.
export const AGED_OUT_REQUEST_IDS_LIMIT = 50

// Raw "Fygaro Settings" Single doctype as ERPNext returns it. Numeric fields
// may arrive as numbers or numeric strings depending on the Frappe field type;
// the caller (fygaro-settings.ts) coerces and validates before use.
export type FygaroSettingsDoc = {
  processor?: string
  processor_fee_percent?: number | string
  processor_fee_fixed?: number | string
  flash_margin_percent?: number | string
  flash_margin_fixed?: number | string
  auto_credit_limit?: number | string
  minimum_topup?: number | string
  auto_credit_enabled?: number | boolean | string
  l1_daily_limit?: number | string
  l2_daily_limit?: number | string
  l3_daily_limit?: number | string
}

// The ERPNext "Referral Settings" Single doctype: the operator-facing kill
// switch for referral reward payouts. One Check field by design.
export type ReferralSettingsDoc = {
  rewards_enabled?: unknown
}

// Raw "Referral Payout Allowlist" doctype row: accounts whose referral reward
// may pay while the global referral program (helm referralReward.enabled) is
// paused. frappe resolves the operator's input to the flash account id at save
// time; flash reads only `account_id` (Mongo _id string) and `enabled`.
export type ReferralPayoutAllowlistDoc = {
  account_id?: string
  enabled?: number | boolean | string
}

// Raw "Fee Discount" doctype row as ERPNext returns it (one row per username,
// operator-managed at /app/fee-discount). Numeric/check fields may arrive as
// numbers or strings; the caller (fee-discounts.ts) coerces and validates
// before use.
export type FeeDiscountDoc = {
  username?: string
  discount_percent?: number | string
  applies_to_topup?: number | boolean | string
  applies_to_cashout?: number | boolean | string
  active?: number | boolean | string
}

export type AllowedCountryDoc = {
  alpha2_code?: string
  country_name?: string
  flash_allowed?: number | boolean | string
}

// Generous on purpose: a read that fails is cached as "unavailable" for the
// settings TTL, which holds top-ups at record-only, so only a truly stuck
// ERPNext should reach this.
const FYGARO_SETTINGS_TIMEOUT_MS = 10_000

// Wall-clock limit on ERPNext reads. Without one a read waits as long as
// ERPNext's own proxy does (two minutes when its web server is stuck, as on
// TEST on 2026-12-19), and every caller waits with it. Reads only: a write
// that times out may still have been applied, so writes keep their own
// handling.
const ERP_READ_TIMEOUT_MS = 30_000

class ErpNextReadTimeoutError extends Error {
  constructor() {
    super(`ERPNext read timed out after ${ERP_READ_TIMEOUT_MS}ms`)
    this.name = "ErpNextReadTimeoutError"
  }
}

const withReadDeadline = <T>(read: Promise<T>): Promise<T> => {
  let timer: NodeJS.Timeout | undefined
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ErpNextReadTimeoutError()), ERP_READ_TIMEOUT_MS)
  })
  const settled = Promise.resolve(read)
  // The losing read is left to settle by itself; swallow its late rejection.
  settled.catch(() => undefined)
  return Promise.race([settled, deadline]).finally(() => clearTimeout(timer))
}

export class ErpNext {
  url: string
  headers: Record<string, string>

  constructor(url: string, sitename: string, creds: FrappeCredentials) {
    this.url = url
    this.headers = {
      "Content-Type": "application/json",
      "Authorization": `token ${creds.apiKey}:${creds.apiSecret}`,
      "Host": sitename,
      "Expect": "",
    }
  }

  async draftCashout(
    offer: ValidOffer,
    { remarks }: { remarks?: string } = {},
  ): Promise<CashoutId | CashoutDraftError> {
    const party = offer.account.erpParty
    if (!party) return new CashoutDraftError("Account missing erpParty field")
    const { payment, payout } = offer.details

    try {
      const response = await axios.post(
        `${this.url}/api/resource/Cashout`,
        {
          customer: party,
          bank_account: payout.bankAccountId,
          transaction_id: payment.invoice.paymentHash,
          wallet_id: payment.userAcct,
          flash_wallet: payment.flashAcct,
          user_receives: Number(payout.amount.asDollars()),
          // 1 USDT = 1 USD; USDTAmount exposes major units via asNumber (no asDollars).
          user_pays: Number(
            payment.amount instanceof USDTAmount
              ? payment.amount.asNumber(2)
              : payment.amount.asDollars(),
          ),
          currency: payout.amount.currencyCode,
          exchange_rate: payout.exchangeRate
            ? Number(payout.exchangeRate.asDollars())
            : undefined,
          flash_fee: Number(payout.serviceFee.asDollars()),
          // Risk signals for the staff member who pays this out by hand
          // (ENG-889). Flag only: nothing here gates the cash-out.
          remarks: remarks || undefined,
        },
        { headers: this.headers },
      )
      return response.data.data.name as CashoutId
    } catch (err) {
      const responseData = isAxiosError(err) ? err.response?.data : undefined
      baseLogger.error({ err, responseData }, "Error drafting Cashout in ERPNext")
      recordExceptionInCurrentSpan({
        error: err,
        attributes: { "erpnext.exception": responseData?.exception },
      })
      return new CashoutDraftError(err)
    }
  }

  async submitCashout(cashoutId: CashoutId): Promise<true | CashoutSubmitError> {
    try {
      await axios.post(
        `${this.url}/api/method/admin_panel.admin_panel.doctype.cashout.cashout.submit_cashout`,
        { name: cashoutId },
        { headers: this.headers },
      )
      return true
    } catch (err) {
      const responseData = isAxiosError(err) ? err.response?.data : undefined
      baseLogger.error({ err, responseData }, "Error submitting Cashout in ERPNext")
      recordExceptionInCurrentSpan({
        error: err,
        attributes: { "erpnext.exception": responseData?.exception },
      })
      return new CashoutSubmitError(err)
    }
  }

  async delete(jeName: string): Promise<void | JournalEntryDeleteError> {
    try {
      await axios.delete(`${this.url}/api/resource/Journal Entry/${jeName}`, {
        headers: this.headers,
      })
    } catch (err) {
      const responseData = isAxiosError(err) ? err.response?.data : undefined
      baseLogger.error({ err, responseData, jeName }, "Error deleting JE in ERPNext")
      recordExceptionInCurrentSpan({
        error: err,
        attributes: { "erpnext.exception": responseData?.exception },
      })
      return new JournalEntryDeleteError(err)
    }
  }

  async postUpgradeRequest(
    req: Validated<AccountUpgradeRequest>,
  ): Promise<{ name: string } | UpgradeRequestCreateError> {
    try {
      const resp = await axios.post(
        `${this.url}/api/resource/Account Upgrade Request`,
        req.toErpnext(),
        { headers: this.headers },
      )
      return { name: resp.data.data.name }
    } catch (err) {
      const responseData = isAxiosError(err) ? err.response?.data : undefined
      // Only identifiers — the request body carries the applicant's name,
      // phone, email and address, which must not land in logs.
      baseLogger.error(
        {
          err,
          responseData,
          username: req.username,
          requestedLevel: req.requestedLevel,
        },
        "Error creating Account Upgrade Request in ERPNext",
      )
      recordExceptionInCurrentSpan({
        error: err,
        attributes: { "erpnext.exception": responseData?.exception },
      })
      return new UpgradeRequestCreateError(err)
    }
  }

  async getAccountUpgradeRequestList(
    filters: AccountUpgradeRequestFilters,
  ): Promise<string[] | UpgradeRequestQueryError> {
    try {
      const resp = await withReadDeadline(
        axios.get(`${this.url}/api/resource/${AccountUpgradeRequest.doctype}`, {
          params: {
            filters: toJson(filters),
            order_by: "creation desc",
          },
          headers: this.headers,
        }),
      )

      return resp.data?.data.map((r: { name: string }) => r.name)
    } catch (err) {
      const responseData = isAxiosError(err) ? err.response?.data : undefined
      baseLogger.error(
        { err, responseData, filters },
        "Error querying Account Upgrade Request from ERPNext",
      )
      recordExceptionInCurrentSpan({
        error: err,
        attributes: { "erpnext.exception": responseData?.exception },
      })
      return new UpgradeRequestQueryError(err)
    }
  }

  async getAccountUpgradeRequestById(
    id: string,
  ): Promise<AccountUpgradeRequest | UpgradeRequestQueryError> {
    try {
      const resp = await withReadDeadline(
        axios.get(`${this.url}/api/resource/Account Upgrade Request/${id}`, {
          headers: this.headers,
        }),
      )

      const request = resp.data?.data
      if (!request) return new UpgradeRequestQueryError("No data in detail response")
      return AccountUpgradeRequest.fromErpnext(request)
    } catch (err) {
      const responseData = isAxiosError(err) ? err.response?.data : undefined
      baseLogger.error(
        { err, responseData, id },
        "Error querying Account Upgrade Request from ERPNext",
      )
      recordExceptionInCurrentSpan({
        error: err,
        attributes: { "erpnext.exception": responseData?.exception },
      })
      return new UpgradeRequestQueryError(err)
    }
  }

  // Decision state only (status + when), for the evidence retention job.
  async getUpgradeRequestDecision(
    id: string,
  ): Promise<UpgradeRequestDecision | UpgradeRequestQueryError> {
    try {
      const resp = await withReadDeadline(
        axios.get(`${this.url}/api/resource/Account Upgrade Request/${id}`, {
          headers: this.headers,
        }),
      )

      const request = resp.data?.data
      if (!request) return new UpgradeRequestQueryError("No data in detail response")
      return {
        name: request.name,
        username: request.username,
        status: request.status,
        decidedAt: fromFrappeDatetime(request.reviewed_at || request.modified),
      }
    } catch (err) {
      const responseData = isAxiosError(err) ? err.response?.data : undefined
      baseLogger.error(
        { err, responseData, id },
        "Error querying Account Upgrade Request decision from ERPNext",
      )
      recordExceptionInCurrentSpan({
        error: err,
        attributes: { "erpnext.exception": responseData?.exception },
      })
      return new UpgradeRequestQueryError(err)
    }
  }

  closeAccountUpgradeRequests = this.setStatusForRequests(
    AccountUpgradeRequest.doctype,
    RequestStatus.Closed,
  )

  // ---- ID Verification (companion of Account Upgrade Request) ----

  async postIdVerification(
    doc: IdVerification,
  ): Promise<{ name: string } | IdVerificationCreateError> {
    try {
      const resp = await axios.post(
        `${this.url}/api/resource/${IdVerification.doctype}`,
        doc.toErpnext(),
        { headers: this.headers },
      )
      const name = resp.data?.data?.name
      if (!name) return new IdVerificationCreateError("No name in create response")
      return { name }
    } catch (err) {
      const responseData = isAxiosError(err) ? err.response?.data : undefined
      const status = isAxiosError(err) ? err.response?.status : undefined
      baseLogger.warn(
        {
          err,
          status,
          responseData,
          upgradeRequest: doc.upgradeRequest,
          identitySource: doc.identitySource,
          evidenceCount: doc.evidence.length,
        },
        "Error creating ID Verification in ERPNext",
      )
      recordExceptionInCurrentSpan({
        error: err,
        attributes: { "erpnext.exception": responseData?.exception },
      })
      return new IdVerificationCreateError(err)
    }
  }

  async getIdVerificationList({
    limitStart = 0,
    pageLength = 100,
  }: {
    limitStart?: number
    pageLength?: number
  } = {}): Promise<string[] | IdVerificationQueryError> {
    try {
      const resp = await withReadDeadline(
        axios.get(`${this.url}/api/resource/${IdVerification.doctype}`, {
          params: {
            fields: JSON.stringify(["name"]),
            order_by: "creation asc",
            limit_start: limitStart,
            limit_page_length: pageLength,
          },
          headers: this.headers,
        }),
      )
      const rows: { name: string }[] = resp.data?.data ?? []
      return rows.map((r) => r.name)
    } catch (err) {
      const responseData = isAxiosError(err) ? err.response?.data : undefined
      baseLogger.error(
        { err, responseData, limitStart, pageLength },
        "Error listing ID Verification from ERPNext",
      )
      recordExceptionInCurrentSpan({
        error: err,
        attributes: { "erpnext.exception": responseData?.exception },
      })
      return new IdVerificationQueryError(err)
    }
  }

  async getIdVerificationById(
    id: string,
  ): Promise<IdVerification | IdVerificationQueryError> {
    try {
      const resp = await withReadDeadline(
        axios.get(`${this.url}/api/resource/${IdVerification.doctype}/${id}`, {
          headers: this.headers,
        }),
      )
      const doc: ErpNextIdVerificationDoc | undefined = resp.data?.data
      if (!doc) return new IdVerificationQueryError("No data in detail response")
      return IdVerification.fromErpnext(doc)
    } catch (err) {
      const responseData = isAxiosError(err) ? err.response?.data : undefined
      baseLogger.error(
        { err, responseData, id },
        "Error querying ID Verification from ERPNext",
      )
      recordExceptionInCurrentSpan({
        error: err,
        attributes: { "erpnext.exception": responseData?.exception },
      })
      return new IdVerificationQueryError(err)
    }
  }

  // Rewrite the evidence child table of one ID Verification. Frappe's REST
  // update is a PUT on the parent: rows are matched by child `name`, and any
  // row missing from the payload is removed — so callers must pass the full
  // table, not just the rows they changed.
  async updateIdVerificationEvidence(
    id: string,
    evidence: ErpNextIdVerificationEvidenceRow[],
  ): Promise<void | IdVerificationUpdateError> {
    try {
      await axios.put(
        `${this.url}/api/resource/${IdVerification.doctype}/${id}`,
        { evidence },
        { headers: this.headers },
      )
    } catch (err) {
      const responseData = isAxiosError(err) ? err.response?.data : undefined
      baseLogger.error(
        { err, responseData, id, rows: evidence.length },
        "Error updating ID Verification evidence in ERPNext",
      )
      recordExceptionInCurrentSpan({
        error: err,
        attributes: { "erpnext.exception": responseData?.exception },
      })
      return new IdVerificationUpdateError(err)
    }
  }

  // Review state of the ID Verification behind one upgrade request, for the
  // customer-facing status query. Latest by `modified` in case a request ever
  // grows a second document (a resubmission). `null` when none exists yet:
  // the Phase 0 insert is non-fatal, so an upgrade request may have no IDV.
  async getIdVerificationByUpgradeRequest(
    upgradeRequestName: string,
  ): Promise<IdVerificationSummary | null | IdVerificationQueryError> {
    try {
      const filters = JSON.stringify([["upgrade_request", "=", upgradeRequestName]])
      const fields = JSON.stringify(["name", "status", "decision_reason", "reviewed_at"])
      const resp = await withReadDeadline(
        axios.get(
          `${this.url}/api/resource/${encodeURIComponent(IdVerification.doctype)}`,
          {
            params: { filters, fields, order_by: "modified desc", limit_page_length: 1 },
            headers: this.headers,
          },
        ),
      )
      const rows: IdVerificationSummary[] = resp.data?.data ?? []
      if (!rows.length) return null
      const row = rows[0]
      return {
        name: row.name,
        status: row.status,
        decision_reason: row.decision_reason || undefined,
        reviewed_at: row.reviewed_at || undefined,
      }
    } catch (err) {
      const responseData = isAxiosError(err) ? err.response?.data : undefined
      baseLogger.error(
        { err, responseData, upgradeRequest: upgradeRequestName },
        "Error querying ID Verification by upgrade request from ERPNext",
      )
      recordExceptionInCurrentSpan({
        error: err,
        attributes: { "erpnext.exception": responseData?.exception },
      })
      return new IdVerificationQueryError(err)
    }
  }

  // One Decision Reason from the registry seeded by admin_panel/setup.py.
  // `null` when the code is unknown (404): a reviewer can retire a code, and
  // the status query then shows the code without a message rather than fail.
  async getDecisionReason(
    code: string,
  ): Promise<DecisionReasonDoc | null | DecisionReasonQueryError> {
    try {
      const resp = await withReadDeadline(
        axios.get(
          `${this.url}/api/resource/${encodeURIComponent("Decision Reason")}/${encodeURIComponent(code)}`,
          { headers: this.headers },
        ),
      )
      const doc = resp.data?.data
      if (!doc) return new DecisionReasonQueryError("No data in detail response")
      return {
        code: doc.code ?? doc.name ?? code,
        outcome: doc.outcome ?? "",
        label: doc.label ?? "",
        user_facing_message: doc.user_facing_message ?? "",
      }
    } catch (err) {
      if (isAxiosError(err) && err.response?.status === 404) return null
      const responseData = isAxiosError(err) ? err.response?.data : undefined
      baseLogger.error(
        { err, responseData, code },
        "Error querying Decision Reason from ERPNext",
      )
      recordExceptionInCurrentSpan({
        error: err,
        attributes: { "erpnext.exception": responseData?.exception },
      })
      return new DecisionReasonQueryError(err)
    }
  }

  closeBankAccountUpdateRequests = this.setStatusForRequests(
    BankAccountUpdateRequest.doctype,
    RequestStatus.Closed,
  )

  private setStatusForRequests(doctype: string, status: RequestStatus) {
    return async (names: string[]): Promise<void | SetDocTypeValueError> => {
      if (names.length === 0) return
      try {
        const docs = names.map((name) => ({
          doctype,
          docname: name,
          status,
        }))

        const resp = await axios.post(
          `${this.url}/api/method/frappe.client.bulk_update`,
          { docs: JSON.stringify(docs) },
          { headers: this.headers },
        )

        const failedDocs = resp.data?.message?.failed_docs
        if (failedDocs?.length) {
          baseLogger.error(
            { failedDocs, names, status },
            "Bulk update failed for some docs",
          )
          return new SetDocTypeValueError(failedDocs)
        }
      } catch (err) {
        const responseData = isAxiosError(err) ? err.response?.data : undefined
        baseLogger.error(
          { err, responseData, names, status },
          "Error bulk updating upgrade request status",
        )
        recordExceptionInCurrentSpan({
          error: err,
          attributes: { "erpnext.exception": responseData?.exception },
        })
        return new SetDocTypeValueError(err)
      }
    }
  }

  async getBankAccountsByCustomer(
    customerName: string,
  ): Promise<BankAccount[] | BankAccountQueryError> {
    try {
      // disabled=0: a Bank Account that ERPNext soft-deleted (it still has linked
      // docs) must vanish from the app AND from the cashout ownership checks,
      // which all read through this method.
      const filters = `[["party_type","=","Customer"],["party","=","${customerName}"],["disabled","=",0]]`
      const fields = `["name","account_name","bank","bank_account_no","branch_code","account_type","currency","is_default"]`
      // limit_page_length=0: Frappe pages at 20 by default, and every ownership
      // check reads through here — an account past row 20 would be invisible.
      const resp = await withReadDeadline(
        axios.get(
          `${this.url}/api/resource/Bank%20Account?filters=${filters}&fields=${fields}&limit_page_length=0`,
          { headers: this.headers },
        ),
      )
      return resp.data?.data ?? []
    } catch (err) {
      const responseData = isAxiosError(err) ? err.response?.data : undefined
      baseLogger.error(
        { err, responseData, customerName },
        "Error querying Bank Account from ERPNext",
      )
      recordExceptionInCurrentSpan({
        error: err,
        attributes: { "erpnext.exception": responseData?.exception },
      })
      return new BankAccountQueryError(err)
    }
  }

  // ---- Self-serve Bank Account writes --------------------------------------
  //
  // These go through the admin_panel banking endpoints rather than the raw
  // `/api/resource` doctype API: the endpoints re-check ownership against
  // `erp_party`, enforce the JMD/USD + Chequing/Savings rules and keep exactly
  // one default per customer. Account numbers are never logged in full.

  async createBankAccount(
    args: CreateBankAccountArgs,
  ): Promise<{ bankAccountId: string } | BankAccountWriteError> {
    const { erpParty, bankName, accountType, currency } = args
    try {
      const resp = await axios.post(
        `${this.url}/api/method/admin_panel.api.banking.add_bank_account`,
        {
          erp_party: erpParty,
          bank_name: bankName,
          account_number: args.accountNumber,
          account_type: accountType,
          currency,
          bank_branch: args.bankBranch,
          account_name: args.accountName,
          set_default: args.setDefault ? 1 : 0,
        },
        { headers: this.headers },
      )

      const message = resp.data?.message
      const bankAccountId = message?.bank_account
      if (!message?.success || typeof bankAccountId !== "string" || !bankAccountId) {
        return new BankAccountCreateError(message?.error ?? "No bank_account in response")
      }
      return { bankAccountId }
    } catch (err) {
      return this.handleBankAccountWriteError(err, BankAccountCreateError, {
        logMessage: "Error creating Bank Account in ERPNext",
        context: {
          erpParty,
          bankName,
          accountType,
          currency,
          accountNumberLast4: last4(args.accountNumber),
        },
      })
    }
  }

  async updateBankAccount(
    args: UpdateBankAccountArgs,
  ): Promise<true | BankAccountWriteError> {
    const { bankAccountId, erpParty, bankName, accountType, currency } = args
    try {
      const resp = await axios.post(
        `${this.url}/api/method/admin_panel.api.banking.update_bank_account`,
        {
          bank_account_id: bankAccountId,
          erp_party: erpParty,
          bank_name: bankName,
          account_number: args.accountNumber,
          account_type: accountType,
          currency,
          bank_branch: args.bankBranch,
          account_name: args.accountName,
        },
        { headers: this.headers },
      )

      const message = resp.data?.message
      if (!message?.success) {
        return new BankAccountUpdateError(message?.error ?? "No success in response")
      }
      return true
    } catch (err) {
      return this.handleBankAccountWriteError(err, BankAccountUpdateError, {
        logMessage: "Error updating Bank Account in ERPNext",
        context: {
          bankAccountId,
          erpParty,
          bankName,
          accountType,
          currency,
          accountNumberLast4: last4(args.accountNumber),
        },
      })
    }
  }

  // Hard-deletes, or soft-deletes (disabled=1) when ERPNext still has documents
  // linked to the Bank Account. Either way it drops out of
  // getBankAccountsByCustomer.
  async deleteBankAccount({
    bankAccountId,
    erpParty,
  }: {
    bankAccountId: string
    erpParty: string
  }): Promise<DeleteBankAccountResult | BankAccountWriteError> {
    try {
      const resp = await axios.post(
        `${this.url}/api/method/admin_panel.api.banking.delete_bank_account`,
        { bank_account_id: bankAccountId, erp_party: erpParty },
        { headers: this.headers },
      )

      const message = resp.data?.message
      if (
        !message ||
        message.success === false ||
        (!message.deleted && !message.disabled)
      ) {
        return new BankAccountDeleteError(
          message?.error ?? "Bank Account was not deleted",
        )
      }
      return {
        bankAccountId: message.bank_account_id ?? bankAccountId,
        deleted: Boolean(message.deleted),
        disabled: Boolean(message.disabled),
        newDefault: message.new_default ?? null,
      }
    } catch (err) {
      return this.handleBankAccountWriteError(err, BankAccountDeleteError, {
        logMessage: "Error deleting Bank Account in ERPNext",
        context: { bankAccountId, erpParty },
      })
    }
  }

  async setDefaultBankAccount({
    bankAccountId,
    erpParty,
  }: {
    bankAccountId: string
    erpParty: string
  }): Promise<true | BankAccountWriteError> {
    try {
      const resp = await axios.post(
        `${this.url}/api/method/admin_panel.api.banking.set_default_bank_account`,
        { bank_account_id: bankAccountId, erp_party: erpParty },
        { headers: this.headers },
      )

      const message = resp.data?.message
      if (!message?.success) {
        return new BankAccountSetDefaultError(message?.error ?? "No success in response")
      }
      return true
    } catch (err) {
      return this.handleBankAccountWriteError(err, BankAccountSetDefaultError, {
        logMessage: "Error setting default Bank Account in ERPNext",
        context: { bankAccountId, erpParty },
      })
    }
  }

  // The banking endpoints refuse bad input with frappe.throw, which surfaces as
  // a 417 whose `_server_messages` carries the human-readable reason (a missing
  // doc is a 404 DoesNotExistError). Tell those deliberate refusals apart from a
  // genuine failure so the app can show something better than "unknown error".
  //
  // Only the refusals banking.py is known to raise are recognised, and the
  // customer-facing text is ours (BankAccountValidationReason), never ERPNext's:
  // any other 417 — a Frappe-internal MandatoryError / LinkValidationError /
  // CharacterLengthExceededError, or "Failed to get method for command ..." when
  // flash ships ahead of the endpoint — is a generic failure.
  private handleBankAccountWriteError(
    err: unknown,
    GenericError: new (message?: string | unknown) => BankAccountWriteError,
    { logMessage, context }: { logMessage: string; context: Record<string, unknown> },
  ): BankAccountWriteError {
    const responseData = isAxiosError(err) ? err.response?.data : undefined
    const status = isAxiosError(err) ? err.response?.status : undefined
    // NOT the raw axios error: its `config.data` is the request body, which
    // carries the full account number.
    const errMessage = err instanceof Error ? err.message : "Unknown error"
    baseLogger.error({ err: errMessage, status, responseData, ...context }, logMessage)
    recordExceptionInCurrentSpan({
      error: new Error(errMessage),
      attributes: { "erpnext.exception": responseData?.exception },
    })

    const reason = frappeServerMessage(responseData)
    const excType: string = responseData?.exc_type ?? ""
    const haystack = `${reason} ${responseData?.exception ?? ""}`.toLowerCase()

    if (haystack.includes("account number") && haystack.includes("already")) {
      return new BankAccountDuplicateNumberError(reason)
    }
    if (
      status === 404 ||
      excType === "DoesNotExistError" ||
      haystack.includes("does not belong to this customer")
    ) {
      return new BankAccountNotOwnedError(reason)
    }
    if (haystack.includes("unknown erp customer")) {
      return new BankAccountUpgradeRequiredError(reason)
    }
    if (haystack.includes("bank account that was removed")) {
      return new BankAccountValidationError(BankAccountValidationReason.OwnRemovedNumber)
    }
    if (haystack.includes("account_type must be")) {
      return new BankAccountValidationError(BankAccountValidationReason.AccountType)
    }
    if (haystack.includes("currency must be")) {
      return new BankAccountValidationError(BankAccountValidationReason.Currency)
    }
    if (haystack.includes("bank_name is required")) {
      return new BankAccountValidationError(BankAccountValidationReason.BankName)
    }
    if (haystack.includes("account_number is required")) {
      return new BankAccountValidationError(BankAccountValidationReason.AccountNumber)
    }
    return new GenericError(reason || errMessage)
  }

  async getCashoutExchangeRate(): Promise<JMDAmount | ExchangeRateQueryError> {
    try {
      // Cashout is money-out, so it settles at the bank's *buy* side (for_buying).
      // The weekly NCB scrape upserts Currency Exchange records; the newest one is
      // the live rate (ERPNext serves the most recent rate <= posting date).
      const filters = `[["from_currency","=","USD"],["to_currency","=","JMD"],["for_buying","=",1]]`
      const fields = `["exchange_rate","date"]`
      const resp = await withReadDeadline(
        axios.get(
          `${this.url}/api/resource/Currency%20Exchange?filters=${filters}&fields=${fields}&order_by=date%20desc&limit_page_length=1`,
          { headers: this.headers },
        ),
      )

      const rate = resp.data?.data?.[0]?.exchange_rate
      if (typeof rate !== "number" || !(rate > 0)) {
        return new ExchangeRateQueryError("No USD->JMD for_buying rate found in ERPNext")
      }

      const jmdRate = JMDAmount.dollars(rate)
      if (jmdRate instanceof Error) return new ExchangeRateQueryError(jmdRate)
      return jmdRate
    } catch (err) {
      const responseData = isAxiosError(err) ? err.response?.data : undefined
      baseLogger.error(
        { err, responseData },
        "Error querying Currency Exchange from ERPNext",
      )
      recordExceptionInCurrentSpan({
        error: err,
        attributes: { "erpnext.exception": responseData?.exception },
      })
      return new ExchangeRateQueryError(err)
    }
  }

  // Bridge deposit audit rows (Bridge Transfer Request, Topup) for one Bridge
  // customer seen since `since`, newest first. Read by the cash-out risk
  // signals (ENG-889), which want the wire's originator name: only the raw
  // webhook payload stored on these rows carries it. Keyed on
  // bridge_customer_id because the deposit writer always sets it, while
  // account_id is stamped only once the IBEX credit lands. `last_seen_at` is
  // written in UTC by toFrappeDatetime, unlike `creation`.
  async listRecentBridgeDepositRows({
    bridgeCustomerId,
    since,
  }: {
    bridgeCustomerId: string
    since: Date
  }): Promise<BridgeDepositRiskRow[] | BridgeDepositHistoryQueryError> {
    try {
      const filters = JSON.stringify([
        [BridgeTransferRequest.doctype, "provider", "=", "Bridge"],
        [
          BridgeTransferRequest.doctype,
          "transaction_type",
          "=",
          BridgeTransferRequestTransactionType.Topup,
        ],
        [BridgeTransferRequest.doctype, "bridge_customer_id", "=", bridgeCustomerId],
        // The `ibex:<txHash>` settle rows carry no Bridge payload.
        [BridgeTransferRequest.doctype, "request_id", "not like", "ibex:%"],
        [
          BridgeTransferRequest.doctype,
          "last_seen_at",
          ">=",
          toFrappeDatetime(since.toISOString()),
        ],
      ])
      const fields = JSON.stringify([
        "request_id",
        "status",
        "amount",
        "currency",
        "last_seen_at",
        "raw_payload_json",
      ])
      const resp = await withReadDeadline(
        axios.get(
          `${this.url}/api/resource/${encodeURIComponent(BridgeTransferRequest.doctype)}`,
          {
            params: {
              filters,
              fields,
              order_by: "last_seen_at desc",
              limit_page_length: 50,
            },
            headers: this.headers,
          },
        ),
      )
      const rows = resp.data?.data
      if (!Array.isArray(rows)) {
        return new BridgeDepositHistoryQueryError("No data in Bridge deposit response")
      }
      return rows as BridgeDepositRiskRow[]
    } catch (err) {
      const responseData = isAxiosError(err) ? err.response?.data : undefined
      baseLogger.error(
        { err, responseData, bridgeCustomerId },
        "Error querying recent Bridge deposits from ERPNext",
      )
      recordExceptionInCurrentSpan({
        error: err,
        attributes: { "erpnext.exception": responseData?.exception },
      })
      return new BridgeDepositHistoryQueryError(err)
    }
  }

  // Reads the "Fygaro Settings" Single doctype (one global row) that carries
  // the operator-tuned processor/margin fees, auto-credit threshold, minimum
  // top-up, and the auto-credit master toggle. The webhook consults this per
  // payment (through a 60s cache) to compute the NET amount to credit.
  async getFygaroSettings(): Promise<FygaroSettingsDoc | FygaroSettingsQueryError> {
    try {
      const resp = await axios.get(
        `${this.url}/api/resource/${encodeURIComponent("Fygaro Settings")}/${encodeURIComponent("Fygaro Settings")}`,
        // Bounded: the public `globals` query and the payment webhook both wait
        // on this read, so an ERPNext that accepts the connection but never
        // answers must fail here rather than hang its callers. `timeout` is an
        // idle timer that a trickling response keeps resetting, so the signal
        // adds the wall-clock deadline.
        {
          headers: this.headers,
          timeout: FYGARO_SETTINGS_TIMEOUT_MS,
          signal: AbortSignal.timeout(FYGARO_SETTINGS_TIMEOUT_MS),
        },
      )
      const data = resp.data?.data
      if (!data)
        return new FygaroSettingsQueryError("No data in Fygaro Settings response")
      return data as FygaroSettingsDoc
    } catch (err) {
      const responseData = isAxiosError(err) ? err.response?.data : undefined
      baseLogger.error(
        { err, responseData },
        "Error querying Fygaro Settings from ERPNext",
      )
      recordExceptionInCurrentSpan({
        error: err,
        attributes: { "erpnext.exception": responseData?.exception },
      })
      return new FygaroSettingsQueryError(err)
    }
  }

  // Reads every ACTIVE "Fee Discount" row (operator-managed whitelist of
  // usernames whose Flash fee is discounted on Fygaro top-ups and/or bank
  // cashouts). The consumers read this through a 60s cache and fail open to a
  // 0% discount, so an ERPNext blip can never block a credit or an offer —
  // it just charges the standard fee.
  async getFeeDiscounts(): Promise<FeeDiscountDoc[] | FeeDiscountQueryError> {
    try {
      // Serialized through axios `params` (not hand-interpolated into the URL)
      // so encoding is the HTTP client's job. `active` is fetched as well as
      // filtered on: validateFeeDiscountDoc re-checks it, so a deactivated row
      // is dropped even if this filter is ever lost or malformed.
      const fields = JSON.stringify([
        "username",
        "discount_percent",
        "applies_to_topup",
        "applies_to_cashout",
        "active",
      ])
      const filters = JSON.stringify([["active", "=", 1]])
      const resp = await withReadDeadline(
        axios.get(`${this.url}/api/resource/${encodeURIComponent("Fee Discount")}`, {
          params: { filters, fields, limit_page_length: 0 },
          headers: this.headers,
        }),
      )
      const data = resp.data?.data
      if (!Array.isArray(data))
        return new FeeDiscountQueryError("No data in Fee Discount response")
      return data as FeeDiscountDoc[]
    } catch (err) {
      const responseData = isAxiosError(err) ? err.response?.data : undefined
      baseLogger.error({ err, responseData }, "Error querying Fee Discount from ERPNext")
      recordExceptionInCurrentSpan({
        error: err,
        attributes: { "erpnext.exception": responseData?.exception },
      })
      return new FeeDiscountQueryError(err)
    }
  }

  // Reads the "Referral Settings" Single doctype — the operator kill switch
  // for referral reward payouts. Consulted before every payout (through a 60s
  // cache in @app/invite/referral-settings); a read failure means "defer the
  // payout", so this must return the error rather than a default.
  async getReferralSettings(): Promise<ReferralSettingsDoc | ReferralSettingsQueryError> {
    try {
      const resp = await withReadDeadline(
        axios.get(
          `${this.url}/api/resource/${encodeURIComponent("Referral Settings")}/${encodeURIComponent("Referral Settings")}`,
          { headers: this.headers },
        ),
      )
      const data = resp.data?.data
      if (!data)
        return new ReferralSettingsQueryError("No data in Referral Settings response")
      return data as ReferralSettingsDoc
    } catch (err) {
      const responseData = isAxiosError(err) ? err.response?.data : undefined
      baseLogger.error(
        { err, responseData },
        "Error querying Referral Settings from ERPNext",
      )
      recordExceptionInCurrentSpan({
        error: err,
        attributes: { "erpnext.exception": responseData?.exception },
      })
      return new ReferralSettingsQueryError(err)
    }
  }

  // Reads every ENABLED "Referral Payout Allowlist" row. Consumed through a
  // 60s FAIL-CLOSED cache in @app/invite/referral-payout-allowlist: an error
  // here means "nobody is allowlisted", so it must return the error rather
  // than a default list.
  async getReferralPayoutAllowlist(): Promise<
    ReferralPayoutAllowlistDoc[] | ReferralPayoutAllowlistQueryError
  > {
    try {
      // `enabled` is fetched as well as filtered on: the reader re-checks it,
      // so a disabled row is dropped even if this filter is ever lost.
      const fields = JSON.stringify(["account_id", "enabled"])
      const filters = JSON.stringify([["enabled", "=", 1]])
      const resp = await withReadDeadline(
        axios.get(
          `${this.url}/api/resource/${encodeURIComponent("Referral Payout Allowlist")}`,
          {
            params: { filters, fields, limit_page_length: 0 },
            headers: this.headers,
          },
        ),
      )
      const data = resp.data?.data
      if (!Array.isArray(data))
        return new ReferralPayoutAllowlistQueryError(
          "No data in Referral Payout Allowlist response",
        )
      return data as ReferralPayoutAllowlistDoc[]
    } catch (err) {
      const responseData = isAxiosError(err) ? err.response?.data : undefined
      baseLogger.error(
        { err, responseData },
        "Error querying Referral Payout Allowlist from ERPNext",
      )
      recordExceptionInCurrentSpan({
        error: err,
        attributes: { "erpnext.exception": responseData?.exception },
      })
      return new ReferralPayoutAllowlistQueryError(err)
    }
  }

  // Countries whose residents Bridge can issue Flash a USD virtual account
  // for: the ERPNext "Allowed Country" doctype rows ops have ticked
  // `flash_allowed`. Read by the bridgeInitiateKyc country gate. Only the
  // allowed rows are fetched; `flash_allowed` is fetched as well as filtered
  // on so the reader can re-check it (a dropped filter must not turn the
  // allowlist into "every country").
  async getAllowedCountries(): Promise<AllowedCountryDoc[] | AllowedCountryQueryError> {
    try {
      const fields = JSON.stringify(["alpha2_code", "country_name", "flash_allowed"])
      const filters = JSON.stringify([["flash_allowed", "=", 1]])
      const resp = await withReadDeadline(
        axios.get(`${this.url}/api/resource/${encodeURIComponent("Allowed Country")}`, {
          params: { filters, fields, limit_page_length: 1000 },
          headers: this.headers,
        }),
      )
      const data = resp.data?.data
      if (!Array.isArray(data))
        return new AllowedCountryQueryError("No data in Allowed Country response")
      return data as AllowedCountryDoc[]
    } catch (err) {
      const responseData = isAxiosError(err) ? err.response?.data : undefined
      baseLogger.error(
        { err, responseData },
        "Error querying Allowed Country from ERPNext",
      )
      recordExceptionInCurrentSpan({
        error: err,
        attributes: { "erpnext.exception": responseData?.exception },
      })
      return new AllowedCountryQueryError(err)
    }
  }

  // Sums the GROSS USD cents of one account's Fygaro card top-ups over a
  // trailing window, for the per-level daily top-up limit gate. Counts every
  // captured USD payment (Fiat Received or Completed — i.e. the card was
  // charged, whether or not it has been credited yet), excludes Cancelled
  // rows, excludes email-attributed rows (see below), and excludes the
  // current delivery's own audit row (written before the gate runs) via
  // excludeRequestId. Non-USD rows are excluded because
  // their `amount` is the raw foreign-currency figure — a 5,000 JMD payment
  // counted at face value would look like $5,000 of prior gross and lock the
  // account out of auto-credit for a day. The window filters on
  // `last_seen_at`, which this code writes in UTC on every upsert (a
  // re-delivery bump only widens the window — fails closed), NOT Frappe's
  // `creation`, which is stored naive in the ERP site's configured time zone:
  // comparing that against a UTC-rendered cutoff would silently shrink the
  // window by the site's UTC offset. Any read/shape/parse problem is an
  // error, not zero — under-counting the window would quietly defeat the cap.
  async sumFygaroTopupGrossCentsSince({
    accountId,
    since,
    excludeRequestId,
  }: {
    accountId: string
    since: Date
    // Omitted by callers with no row of their own to exclude (the pre-charge
    // allowance check runs before any payment exists). Omitting it drops the
    // filter entirely rather than sending a sentinel that must be guaranteed
    // never to collide with a real request_id.
    excludeRequestId?: string
  }): Promise<FygaroTopupWindow | FygaroTopupHistoryQueryError> {
    try {
      const filters = JSON.stringify([
        [BridgeTransferRequest.doctype, "provider", "=", "Fygaro"],
        [
          BridgeTransferRequest.doctype,
          "transaction_type",
          "=",
          BridgeTransferRequestTransactionType.Topup,
        ],
        [BridgeTransferRequest.doctype, "account_id", "=", accountId],
        [BridgeTransferRequest.doctype, "currency", "=", "USD"],
        [
          BridgeTransferRequest.doctype,
          "status",
          "in",
          [
            BridgeTransferRequestStatus.FiatReceived,
            BridgeTransferRequestStatus.Completed,
          ],
        ],
        [
          BridgeTransferRequest.doctype,
          "last_seen_at",
          ">=",
          toFrappeDatetime(since.toISOString()),
        ],
        ...(excludeRequestId === undefined
          ? []
          : [[BridgeTransferRequest.doctype, "request_id", "!=", excludeRequestId]]),
      ])
      const fields = JSON.stringify([
        "request_id",
        "amount",
        "source_systems_seen",
        "failure_reason",
        // Read alongside the reason because the reason ALONE cannot decide the
        // exclusion: a Completed row delivered value whatever reason it once
        // carried. See the guard below.
        "status",
        "last_seen_at",
      ])
      const resp = await withReadDeadline(
        axios.get(
          `${this.url}/api/resource/${encodeURIComponent(BridgeTransferRequest.doctype)}`,
          {
            params: { filters, fields, limit_page_length: 0 },
            headers: this.headers,
          },
        ),
      )
      const rows = resp.data?.data
      if (!Array.isArray(rows)) {
        return new FygaroTopupHistoryQueryError("No data in top-up history response")
      }
      let sumCents = 0
      // Oldest row still counted. Its 24h anniversary is the moment the
      // customer's allowance actually frees up, which is the only useful thing
      // to tell someone who has just been refused.
      let oldestCountedMs: number | undefined
      for (const row of rows as {
        request_id?: string
        amount?: number | string | null
        source_systems_seen?: string | null
        failure_reason?: string | null
        status?: string | null
        last_seen_at?: string | null
      }[]) {
        // A row that carries a failure reason was captured by Fygaro and
        // deliberately NOT credited — the customer received no value from it,
        // so it must not consume the allowance that governs value received.
        // Refunds are not an option operationally, so the only way an
        // uncredited payment leaves the window is by ageing out; counting it
        // meanwhile would refuse the customer's NEXT legitimate top-up on the
        // strength of one we already refused.
        //
        // A row still in flight has no reason yet and DOES count, which is what
        // stops two rapid payments both passing the gate.
        //
        // STATUS OVERRIDES THE REASON. `failure_reason` is never cleared —
        // `completeFygaroTopup` omits the field entirely, so `applyUpdateGuards`
        // leaves whatever is stored intact — which means a payment refused for
        // `daily-limit-exceeded` and then hand-credited by ops (the exact action
        // the "manual credit needed" alert asks for) would be exempt from this
        // sum forever. That account would receive $160 of value against a $125
        // cap while the gate still read $100 spent, and could auto-credit the
        // rest of the cap on top. A Completed row delivered value; it counts.
        //
        // Filtered in JS for the same reason as the marker below: a Frappe
        // `["failure_reason","is","not set"]` filter inverts awkwardly around
        // NULL, and getting it wrong under-counts the window.
        const failureReasonSet =
          row.failure_reason != null && String(row.failure_reason).trim() !== ""
        if (failureReasonSet && row.status !== BridgeTransferRequestStatus.Completed) {
          continue
        }
        // An email-attributed row got its account_id from the payer-typed
        // checkout email — input nobody verified against an identity. Letting
        // it into this sum would let ANY card payment burn the named account's
        // daily allowance: a relative paying for someone else, or an attacker
        // who merely knows a victim's email, could lock them out of
        // auto-credit for 24h. Those rows stay display-only — including after
        // an ops hand-credit, since source_systems_seen merges as a union and
        // keeps the marker. A hand-credit is a human decision outside this
        // auto-credit gate, so leaving it out of the cap is the safe side.
        //
        // Filtered here in JS rather than with a Frappe
        // `["source_systems_seen","not like","%email_attribution%"]` filter on
        // purpose: SQL evaluates `NULL NOT LIKE '%x%'` to NULL (falsy), so
        // that filter would silently drop every row with an empty
        // source_systems_seen from the window — under-counting the gross and
        // quietly defeating the cap, the exact failure this method's other
        // guards refuse to accept.
        if (isEmailAttributedRow(row.source_systems_seen)) continue
        // Frappe's list API returns null for unset fields, and Number(null)
        // is 0 — a null amount must fail closed like any other unparsable
        // row, not silently contribute nothing to the sum.
        if (row.amount == null) {
          return new FygaroTopupHistoryQueryError(
            `Missing amount on ${row.request_id ?? "<unknown row>"}`,
          )
        }
        const cents = Math.round(Number(row.amount) * 100)
        if (!Number.isFinite(cents)) {
          return new FygaroTopupHistoryQueryError(
            `Non-numeric amount on ${row.request_id ?? "<unknown row>"}`,
          )
        }
        sumCents += cents
        // Stored UTC (written by us via toFrappeDatetime), unlike `creation`
        // which Frappe renders in the site timezone. Appending Z keeps the
        // parse explicit rather than leaning on the runtime's local guess.
        const seenMs = row.last_seen_at
          ? Date.parse(`${String(row.last_seen_at).replace(" ", "T")}Z`)
          : NaN
        if (
          Number.isFinite(seenMs) &&
          (oldestCountedMs === undefined || seenMs < oldestCountedMs)
        ) {
          oldestCountedMs = seenMs
        }
      }
      return { grossCents: sumCents, oldestCountedMs }
    } catch (err) {
      const responseData = isAxiosError(err) ? err.response?.data : undefined
      baseLogger.error(
        { err, responseData, accountId },
        "Error summing Fygaro top-up history from ERPNext",
      )
      recordExceptionInCurrentSpan({
        error: err,
        attributes: { "erpnext.exception": responseData?.exception },
      })
      return new FygaroTopupHistoryQueryError(err)
    }
  }

  async listBanks(): Promise<Bank[] | BanksQueryError> {
    try {
      const resp = await withReadDeadline(
        axios.get(`${this.url}/api/resource/Bank`, {
          params: { limit_page_length: 0 },
          headers: this.headers,
        }),
      )

      const data = resp.data?.data
      if (!data) return new BanksQueryError("No data in response")

      return data
    } catch (err) {
      const responseData = isAxiosError(err) ? err.response?.data : undefined
      baseLogger.error({ err, responseData }, "Error querying Banks from ERPNext")
      recordExceptionInCurrentSpan({
        error: err,
        attributes: { "erpnext.exception": responseData?.exception },
      })
      return new BanksQueryError(err)
    }
  }

  async postBankAccountUpdateRequest(
    req: BankAccountUpdateRequest,
  ): Promise<{ name: string } | BankAccountUpdateRequestCreateError> {
    try {
      const resp = await axios.post(
        `${this.url}/api/resource/${encodeURIComponent(BankAccountUpdateRequest.doctype)}`,
        req.toErpnext(),
        { headers: this.headers },
      )
      return { name: resp.data.data.name }
    } catch (err) {
      const responseData = isAxiosError(err) ? err.response?.data : undefined
      baseLogger.error(
        { err, responseData, ...req.toErpnext() },
        "Error creating Bank Account Update Request in ERPNext",
      )
      recordExceptionInCurrentSpan({
        error: err,
        attributes: { "erpnext.exception": responseData?.exception },
      })
      return new BankAccountUpdateRequestCreateError(err)
    }
  }

  async getOpenBankAccountUpdateRequestsForAccount(
    bankAccountId: string,
  ): Promise<BankAccountUpdateRequest[] | BankAccountUpdateRequestQueryError> {
    try {
      const filters = JSON.stringify([
        ["bank_account", "=", bankAccountId],
        ["status", "=", RequestStatus.Pending],
      ])
      const fields = JSON.stringify([
        "name",
        "party",
        "bank_account",
        "status",
        "bank_name",
        "bank_branch",
        "account_type",
        "currency",
        "account_number",
        "support_note",
      ])
      const resp = await withReadDeadline(
        axios.get(
          `${this.url}/api/resource/${encodeURIComponent(BankAccountUpdateRequest.doctype)}`,
          {
            params: { filters, fields, order_by: "creation desc" },
            headers: this.headers,
          },
        ),
      )
      const rows: ErpNextBankAccountUpdateRequestData[] = resp.data?.data ?? []
      return rows.map((r) => BankAccountUpdateRequest.fromErpnext(r))
    } catch (err) {
      const responseData = isAxiosError(err) ? err.response?.data : undefined
      baseLogger.error(
        { err, responseData, bankAccountId },
        "Error querying Bank Account Update Request from ERPNext",
      )
      recordExceptionInCurrentSpan({
        error: err,
        attributes: { "erpnext.exception": responseData?.exception },
      })
      return new BankAccountUpdateRequestQueryError(err)
    }
  }

  // Most-recent request for an account (any status), so the API can surface
  // both "Pending" (under review) and "Rejected" (needs the user's attention),
  // and fall silent once the latest request is Approved or Closed.
  async getLatestBankAccountUpdateRequestForAccount(
    bankAccountId: string,
  ): Promise<BankAccountUpdateRequest | undefined | BankAccountUpdateRequestQueryError> {
    try {
      const filters = JSON.stringify([["bank_account", "=", bankAccountId]])
      const fields = JSON.stringify([
        "name",
        "party",
        "bank_account",
        "status",
        "bank_name",
        "bank_branch",
        "account_type",
        "currency",
        "account_number",
        "support_note",
      ])
      const resp = await withReadDeadline(
        axios.get(
          `${this.url}/api/resource/${encodeURIComponent(BankAccountUpdateRequest.doctype)}`,
          {
            params: { filters, fields, order_by: "creation desc", limit_page_length: 1 },
            headers: this.headers,
          },
        ),
      )
      const rows: ErpNextBankAccountUpdateRequestData[] = resp.data?.data ?? []
      return rows.length ? BankAccountUpdateRequest.fromErpnext(rows[0]) : undefined
    } catch (err) {
      const responseData = isAxiosError(err) ? err.response?.data : undefined
      baseLogger.error(
        { err, responseData, bankAccountId },
        "Error querying latest Bank Account Update Request from ERPNext",
      )
      recordExceptionInCurrentSpan({
        error: err,
        attributes: { "erpnext.exception": responseData?.exception },
      })
      return new BankAccountUpdateRequestQueryError(err)
    }
  }

  async upsertBridgeTransferRequest(
    request: BridgeTransferRequest,
  ): Promise<true | BridgeTransferRequestUpsertError> {
    const payload = request.toErpnext()
    const requestId = payload.request_id

    try {
      const existing = await this.findBridgeTransferRequest(requestId)
      if (existing instanceof BridgeTransferRequestUpsertError) return existing

      if (existing) {
        await axios.put(
          `${this.url}/api/resource/${encodeURIComponent(BridgeTransferRequest.doctype)}/${encodeURIComponent(existing.name)}`,
          this.applyUpdateGuards(payload, existing),
          { headers: this.headers },
        )
        return true
      }

      try {
        await axios.post(
          `${this.url}/api/resource/${BridgeTransferRequest.doctype}`,
          payload,
          { headers: this.headers },
        )
        return true
      } catch (err) {
        if (!this.isDuplicateRequestError(err)) throw err

        const raced = await this.findBridgeTransferRequest(requestId)
        if (raced instanceof BridgeTransferRequestUpsertError) return raced
        if (!raced) throw err

        await axios.put(
          `${this.url}/api/resource/${encodeURIComponent(BridgeTransferRequest.doctype)}/${encodeURIComponent(raced.name)}`,
          this.applyUpdateGuards(payload, raced),
          { headers: this.headers },
        )
        return true
      }
    } catch (err) {
      const responseData = isAxiosError(err) ? err.response?.data : undefined
      baseLogger.error(
        { err, responseData, requestId },
        "Error upserting Bridge Transfer Request in ERPNext",
      )
      recordExceptionInCurrentSpan({
        error: err,
        attributes: { "erpnext.exception": responseData?.exception },
      })
      return new BridgeTransferRequestUpsertError(err)
    }
  }

  // Promote the deposit-side Topup audit row (keyed by Bridge deposit id, not
  // the `ibex:<txHash>` settle row) to Completed once the IBEX crypto receive
  // has been observed for its destination tx hash. "not_found" is normal when
  // the crypto receive lands before Bridge's payment_processed webhook has
  // stamped the deposit row with the tx hash — the deposit writer covers that
  // ordering by checking for the settle row itself.
  async completeBridgeTopupByTxHash({
    txHash,
    accountId,
    walletId,
  }: {
    txHash: string
    accountId?: string
    walletId?: string
  }): Promise<
    | "completed"
    | "already_completed"
    | "kept_failed"
    | "not_found"
    | BridgeTransferRequestUpsertError
  > {
    try {
      const filters = JSON.stringify([
        [BridgeTransferRequest.doctype, "ibex_tx_hash", "=", txHash],
        [
          BridgeTransferRequest.doctype,
          "transaction_type",
          "=",
          BridgeTransferRequestTransactionType.Topup,
        ],
        [BridgeTransferRequest.doctype, "request_id", "not like", "ibex:%"],
      ])
      const fields = JSON.stringify(["name", "status", "source_systems_seen"])
      const resp = await withReadDeadline(
        axios.get(
          `${this.url}/api/resource/${encodeURIComponent(BridgeTransferRequest.doctype)}`,
          {
            params: { filters, fields, limit_page_length: 1 },
            headers: this.headers,
          },
        ),
      )

      const doc: BridgeTransferRequestDoc | undefined = resp.data?.data?.[0]
      if (!doc?.name) return "not_found"
      if (doc.status === BridgeTransferRequestStatus.Completed) {
        return "already_completed"
      }

      // Failed outranks Completed (BRIDGE_TRANSFER_STATUS_RANK): a deposit
      // Bridge refunded stays Failed. The credit did happen, so the row still
      // gets the credited account and wallet, and the caller is told so it can
      // raise the mismatch.
      if (doc.status === BridgeTransferRequestStatus.Failed) {
        await axios.put(
          `${this.url}/api/resource/${encodeURIComponent(BridgeTransferRequest.doctype)}/${encodeURIComponent(doc.name)}`,
          {
            account_id: accountId,
            wallet_id: walletId,
            source_systems_seen: mergeSourceSystemsSeen(
              doc.source_systems_seen,
              "ibex_crypto_receive",
            ),
            last_seen_at: toFrappeDatetime(),
          },
          { headers: this.headers },
        )
        return "kept_failed"
      }

      await axios.put(
        `${this.url}/api/resource/${encodeURIComponent(BridgeTransferRequest.doctype)}/${encodeURIComponent(doc.name)}`,
        {
          status: BridgeTransferRequestStatus.Completed,
          account_id: accountId,
          wallet_id: walletId,
          source_systems_seen: mergeSourceSystemsSeen(
            doc.source_systems_seen,
            "ibex_crypto_receive",
          ),
          last_seen_at: toFrappeDatetime(),
        },
        { headers: this.headers },
      )
      return "completed"
    } catch (err) {
      const responseData = isAxiosError(err) ? err.response?.data : undefined
      baseLogger.error(
        { err, responseData, txHash },
        "Error promoting Bridge Transfer Request to Completed in ERPNext",
      )
      recordExceptionInCurrentSpan({
        error: err,
        attributes: { "erpnext.exception": responseData?.exception },
      })
      return new BridgeTransferRequestUpsertError(err)
    }
  }

  // Append an ops note to an existing row's failure_reason without touching its
  // status or any other field. Used for Bridge funds requests (wire recalls),
  // which arrive by polling long after the deposit row was written. Idempotent:
  // a note already present in the reason is not appended twice.
  async appendBridgeTransferRequestFailureReason({
    requestId,
    note,
    sourceSystem,
  }: {
    requestId: string
    note: string
    sourceSystem: string
  }): Promise<
    "updated" | "already_recorded" | "not_found" | BridgeTransferRequestUpsertError
  > {
    const existing = await this.findBridgeTransferRequest(requestId)
    if (existing instanceof BridgeTransferRequestUpsertError) return existing
    if (!existing) return "not_found"

    const current = existing.failure_reason?.trim() ?? ""
    if (current.includes(note)) return "already_recorded"

    try {
      await axios.put(
        `${this.url}/api/resource/${encodeURIComponent(BridgeTransferRequest.doctype)}/${encodeURIComponent(existing.name)}`,
        {
          failure_reason: current ? `${current}; ${note}` : note,
          source_systems_seen: mergeSourceSystemsSeen(
            existing.source_systems_seen,
            sourceSystem,
          ),
          last_seen_at: toFrappeDatetime(),
        },
        { headers: this.headers },
      )
      return "updated"
    } catch (err) {
      const responseData = isAxiosError(err) ? err.response?.data : undefined
      baseLogger.error(
        { err, responseData, requestId },
        "Error appending failure reason to Bridge Transfer Request in ERPNext",
      )
      recordExceptionInCurrentSpan({
        error: err,
        attributes: { "erpnext.exception": responseData?.exception },
      })
      return new BridgeTransferRequestUpsertError(err)
    }
  }

  private applyUpdateGuards(
    payload: ReturnType<BridgeTransferRequest["toErpnext"]>,
    existing: BridgeTransferRequestDoc,
  ): ReturnType<BridgeTransferRequest["toErpnext"]> {
    const merged = mergeSourceSystemsSeen(
      existing.source_systems_seen,
      payload.source_systems_seen,
    )

    // `source_systems_seen` accumulates as a union so no writer erases another
    // writer's provenance — with one exception. `email_attribution` is not
    // provenance; it is a live claim about how THIS row's account_id was
    // resolved, and the daily-cap sum reads it to decide whether the row counts
    // (sumFygaroTopupGrossCentsSince). A later delivery that attributes the same
    // transaction from customReference (verified) must therefore CLEAR it: a
    // sticky marker would keep a verified, already-credited top-up out of the
    // account's trailing-24h gross forever, handing it a second full daily
    // allowance. Only an incoming payload that both names an account and does
    // not claim email attribution can clear it — an unattributed re-delivery
    // (no account_id) leaves the existing marker alone.
    const guarded = {
      ...payload,
      source_systems_seen:
        payload.account_id && !isEmailAttributedRow(payload.source_systems_seen)
          ? dropSourceSystem(merged, EMAIL_ATTRIBUTION_SOURCE_SYSTEM)
          : merged,
    }

    if (payload.transaction_type !== BridgeTransferRequestTransactionType.Topup) {
      return guarded
    }

    if (
      existing.status &&
      (BRIDGE_TRANSFER_STATUS_RANK[existing.status] ?? -1) >
        (BRIDGE_TRANSFER_STATUS_RANK[payload.status] ?? -1)
    ) {
      // An older event (e.g. a refund_in_flight retry landing after refunded)
      // keeps neither its status nor its reason: the row already says more.
      // An undefined field is left out of the JSON body, so the stored reason
      // stays as it is.
      guarded.status = existing.status as BridgeTransferRequestStatus
      guarded.failure_reason = undefined
      return guarded
    }

    // A deposit event that sets a reason replaces the stored one, but never the
    // recall notes the funds-request watcher appended: the watcher writes each
    // note once, so a note erased here is gone for good.
    if (payload.failure_reason && existing.failure_reason) {
      const kept = existing.failure_reason
        .split("; ")
        .map((segment) => segment.trim())
        .filter(
          (segment) =>
            segment.startsWith(RECALL_NOTE_PREFIX) &&
            !payload.failure_reason?.includes(segment),
        )
      if (kept.length > 0) {
        guarded.failure_reason = [payload.failure_reason, ...kept].join("; ")
      }
    }

    return guarded
  }

  // Net USD actually credited to customers from Fygaro card top-ups since
  // `since`: the treasury's burn. Completed rows only (money moved), summed on
  // final_amount — the NET that left the bankowner wallet, not the gross the
  // card was charged. Rows with no final_amount (older hand-completed rows,
  // ENG-549) cannot be counted and are skipped with a log line; the result is
  // a lower bound, which under-states burn and so OVER-states runway — the
  // caller's floor check stays the hard backstop. An unconfigured client or
  // a failed read is an error, never zero: "no burn" would read as infinite
  // runway.
  async sumFygaroCompletedNetCentsSince({
    since,
  }: {
    since: Date
  }): Promise<number | FygaroTopupHistoryQueryError> {
    try {
      const filters = JSON.stringify([
        [BridgeTransferRequest.doctype, "provider", "=", "Fygaro"],
        [
          BridgeTransferRequest.doctype,
          "transaction_type",
          "=",
          BridgeTransferRequestTransactionType.Topup,
        ],
        [
          BridgeTransferRequest.doctype,
          "status",
          "=",
          BridgeTransferRequestStatus.Completed,
        ],
        [
          BridgeTransferRequest.doctype,
          "last_seen_at",
          ">=",
          toFrappeDatetime(since.toISOString()),
        ],
      ])
      const fields = JSON.stringify(["request_id", "final_amount"])
      const resp = await withReadDeadline(
        axios.get(
          `${this.url}/api/resource/${encodeURIComponent(BridgeTransferRequest.doctype)}`,
          {
            params: { filters, fields, limit_page_length: 0 },
            headers: this.headers,
          },
        ),
      )
      const rows = resp.data?.data
      if (!Array.isArray(rows)) {
        return new FygaroTopupHistoryQueryError("No data in completed top-up response")
      }
      let sumCents = 0
      for (const row of rows as {
        request_id?: string
        final_amount?: number | string | null
      }[]) {
        if (row.final_amount == null || String(row.final_amount).trim() === "") {
          baseLogger.info(
            { requestId: row.request_id },
            "Fygaro burn: Completed row without final_amount skipped",
          )
          continue
        }
        const cents = Math.round(Number(row.final_amount) * 100)
        if (!Number.isFinite(cents)) {
          return new FygaroTopupHistoryQueryError(
            `Non-numeric final_amount on ${row.request_id ?? "<unknown row>"}`,
          )
        }
        sumCents += cents
      }
      return sumCents
    } catch (err) {
      const responseData = isAxiosError(err) ? err.response?.data : undefined
      baseLogger.error(
        { err, responseData },
        "Error summing completed Fygaro top-ups from ERPNext",
      )
      recordExceptionInCurrentSpan({
        error: err,
        attributes: { "erpnext.exception": responseData?.exception },
      })
      return new FygaroTopupHistoryQueryError(err)
    }
  }

  // Fygaro card payments that were captured but never credited AND were never
  // refused: status Fiat Received with no failure_reason. That is exactly the
  // shape a failed credit leaves behind (payment.ts deliberately does not stamp
  // a reason on a failed send, so the row keeps counting against the daily
  // cap while a retry is pending) — and the shape the stranded-credit sweep
  // exists to clear. Refusals (over-limit, under-minimum, ...) carry a
  // failure_reason and are excluded; email-attributed rows are excluded because
  // auto-credit never keys off a payer-typed email. Oldest first, so a
  // per-sweep cap drains the backlog in arrival order.
  //
  // One query shape, two cutoffs: `listUncreditedFygaroTopups` takes the rows
  // INSIDE the sweep's window (last_seen_at >= since) and
  // `countAgedOutUncreditedFygaroTopups` the rows that fell OUT of it
  // (last_seen_at < before). They must agree on every other filter or a row
  // could leave one set without entering the other.
  //
  // The two paths want different columns. The candidate path (`>=`) re-runs
  // the credit, so it needs `amount`, `currency` and `raw_payload_json`. The
  // count path (`<`) only classifies and counts — and its result set is the
  // ENTIRE historical refusal backlog (every refused and every email-attributed
  // row stays Fiat Received forever, and the JS-side exclusions below can only
  // drop them after they arrive), re-read every tick and growing. So it asks
  // for the five small columns the exclusions and the page read, never the
  // payloads.
  private async queryUncreditedFygaroTopups(
    lastSeenAtOp: ">=" | "<",
    cutoff: Date,
  ): Promise<UncreditedFygaroTopupRow[] | FygaroTopupHistoryQueryError> {
    try {
      const filters = JSON.stringify([
        [BridgeTransferRequest.doctype, "provider", "=", "Fygaro"],
        [
          BridgeTransferRequest.doctype,
          "transaction_type",
          "=",
          BridgeTransferRequestTransactionType.Topup,
        ],
        [
          BridgeTransferRequest.doctype,
          "status",
          "=",
          BridgeTransferRequestStatus.FiatReceived,
        ],
        [BridgeTransferRequest.doctype, "currency", "=", "USD"],
        [
          BridgeTransferRequest.doctype,
          "last_seen_at",
          lastSeenAtOp,
          toFrappeDatetime(cutoff.toISOString()),
        ],
      ])
      const fields = JSON.stringify(
        lastSeenAtOp === ">="
          ? [
              "name",
              "request_id",
              "account_id",
              "amount",
              "currency",
              "failure_reason",
              "source_systems_seen",
              "raw_payload_json",
              "last_seen_at",
            ]
          : [
              "request_id",
              "account_id",
              "failure_reason",
              "source_systems_seen",
              "last_seen_at",
            ],
      )
      const resp = await withReadDeadline(
        axios.get(
          `${this.url}/api/resource/${encodeURIComponent(BridgeTransferRequest.doctype)}`,
          {
            params: {
              filters,
              fields,
              order_by: "last_seen_at asc",
              // Over-fetch: the failure_reason / email-attribution exclusions
              // below are JS-side (a Frappe "is not set" filter inverts around
              // NULL), so a SQL limit could return only refused rows and starve
              // the ones that need crediting.
              limit_page_length: 0,
            },
            headers: this.headers,
          },
        ),
      )
      const rows = resp.data?.data
      if (!Array.isArray(rows)) {
        return new FygaroTopupHistoryQueryError("No data in uncredited top-up response")
      }
      const out: UncreditedFygaroTopupRow[] = []
      for (const row of rows as UncreditedFygaroTopupRow[]) {
        const failureReasonSet =
          row.failure_reason != null && String(row.failure_reason).trim() !== ""
        if (failureReasonSet) continue
        if (isEmailAttributedRow(row.source_systems_seen)) continue
        if (!row.account_id || !row.request_id) continue
        out.push(row)
      }
      return out
    } catch (err) {
      const responseData = isAxiosError(err) ? err.response?.data : undefined
      baseLogger.error(
        { err, responseData, lastSeenAtOp },
        "Error listing uncredited Fygaro top-ups from ERPNext",
      )
      recordExceptionInCurrentSpan({
        error: err,
        attributes: { "erpnext.exception": responseData?.exception },
      })
      return new FygaroTopupHistoryQueryError(err)
    }
  }

  async listUncreditedFygaroTopups({
    since,
    limit,
  }: {
    since: Date
    limit: number
  }): Promise<UncreditedFygaroTopupRow[] | FygaroTopupHistoryQueryError> {
    const rows = await this.queryUncreditedFygaroTopups(">=", since)
    if (rows instanceof Error) return rows
    // Cap AFTER the exclusions, so refused rows cannot starve credit-able ones.
    return rows.slice(0, limit)
  }

  // The stranded rows the sweep can no longer see: same shape as above, but
  // last_seen_at is OLDER than the window. A retry that keeps failing (or a row
  // that sat uncovered through a slow refill) never touches last_seen_at, so
  // on day lookback+1 it silently leaves the candidate list while the money is
  // still captured and undelivered. The sweep pages on this count so "gave up"
  // is never silent. Oldest first, so `oldest` is the row that has waited
  // longest.
  async countAgedOutUncreditedFygaroTopups({
    before,
  }: {
    before: Date
  }): Promise<AgedOutUncreditedFygaroTopups | FygaroTopupHistoryQueryError> {
    const rows = await this.queryUncreditedFygaroTopups("<", before)
    if (rows instanceof Error) return rows
    const oldest = rows[0]
    const capped = rows.slice(0, AGED_OUT_REQUEST_IDS_LIMIT)
    return {
      count: rows.length,
      oldestRequestId: oldest?.request_id,
      oldestLastSeenAt: oldest?.last_seen_at ?? undefined,
      requestIds: capped.map((r) => r.request_id),
      agedOutRows: capped.map((r) => ({
        requestId: r.request_id,
        lastSeenAt: r.last_seen_at ?? undefined,
      })),
    }
  }

  async findBridgeTransferRequest(
    requestId: string,
  ): Promise<BridgeTransferRequestDoc | undefined | BridgeTransferRequestUpsertError> {
    try {
      const filters = JSON.stringify([
        [BridgeTransferRequest.doctype, "request_id", "=", requestId],
      ])
      const fields = JSON.stringify([
        "name",
        "status",
        "source_systems_seen",
        "account_id",
        "wallet_id",
        // Frappe returns ONLY the fields named here, so an omission is a silent
        // undefined at the call site, not a type error. `final_amount` is what
        // lets the already-credited guard re-stamp the customer's status with
        // the net that actually reached the wallet.
        "final_amount",
        "failure_reason",
      ])
      const resp = await withReadDeadline(
        axios.get(
          `${this.url}/api/resource/${encodeURIComponent(BridgeTransferRequest.doctype)}`,
          {
            params: { filters, fields, limit_page_length: 1 },
            headers: this.headers,
          },
        ),
      )

      const doc = resp.data?.data?.[0]
      return doc?.name ? doc : undefined
    } catch (err) {
      const responseData = isAxiosError(err) ? err.response?.data : undefined
      baseLogger.error(
        { err, responseData, requestId },
        "Error querying Bridge Transfer Request from ERPNext",
      )
      recordExceptionInCurrentSpan({
        error: err,
        attributes: { "erpnext.exception": responseData?.exception },
      })
      return new BridgeTransferRequestUpsertError(err)
    }
  }

  private isDuplicateRequestError(err: unknown): boolean {
    if (!isAxiosError(err)) return false
    const status = err.response?.status
    const responseData = err.response?.data
    const message = JSON.stringify(responseData ?? err.message).toLowerCase()
    return status === 409 || message.includes("duplicate") || message.includes("unique")
  }
}

// Only instantiate if config is available, otherwise export a null-safe placeholder
const erpNextInstance = FrappeConfig?.url
  ? new ErpNext(FrappeConfig.url, FrappeConfig.sitename, FrappeConfig.credentials)
  : null

export default erpNextInstance as ErpNext
