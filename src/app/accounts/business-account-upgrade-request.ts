import { AccountsRepository, UsersRepository } from "@services/mongoose"
import { IdentityRepository } from "@services/kratos"
import { notifyOpsEvent } from "@services/alerts/ops-events"
import ErpNext from "@services/frappe/ErpNext"

import {
  AccountUpgradeRequest,
  RequestStatus,
} from "@services/frappe/models/AccountUpgradeRequest"
import { BankAccount } from "@services/frappe/models/BankAccount"
import { DomainError, ValidationError, hasMarkup, isPlantedCode } from "@domain/shared"
import { AccountLevel, UpgradeEvidenceInput, legacyIdDocumentKey } from "@domain/accounts"
import { SetDocTypeValueError, UpgradeRequestQueryError } from "@services/frappe/errors"
import { SearchFilter } from "@services/frappe/SearchFilters"

import {
  maybeSnapshotBridgeCustomer,
  prepareUpgradeEvidence,
  recordIdVerification,
} from "./record-id-verification"
import { AbuseStrikeReasons, recordAbuseStrike } from "./record-abuse-strike"

type RequestId = string & { __brand: "UpgradeRequestId" }
type UpgradeStatusResponse = {
  id: RequestId
  status: RequestStatus
}

export class CreateUpgradeRequestError extends DomainError {}

export type Address = {
  title: string
  line1: string
  line2?: string
  city: string
  state: string
  postalCode?: string
  country: string // Should fetch from ErpNext options
}

type ProUpgradeRequest = {
  level: typeof AccountLevel.Pro
  accountId: AccountId
  fullName: string
  address: Address
  terminalsRequested: number
  bankAccount?: BankAccount
  idDocument: string
  // Structured identity evidence (docs/id-verification.md). Optional: the
  // legacy idDocument key alone is still accepted.
  evidence?: UpgradeEvidenceInput[] | null
}

type MerchantUpgradeRequest = {
  level: typeof AccountLevel.Merchant
  accountId: AccountId
  fullName: string
  address: Address
  terminalsRequested: number
  // Optional: a business (L3) upgrade may reuse a bank account already on file
  // in ERPNext (ENG-516 capability flow), in which case none is re-submitted.
  bankAccount?: BankAccount
  idDocument: string
  evidence?: UpgradeEvidenceInput[] | null
}

type UpgradeRequest = ProUpgradeRequest | MerchantUpgradeRequest

// Everything in the request that is free text and reaches ERPNext.
const freeText = ({
  fullName,
  address,
  bankAccount,
  idDocument,
  evidence,
}: UpgradeRequest): Record<string, string | null | undefined> => ({
  "full name": fullName,
  "address title": address?.title,
  "address line 1": address?.line1,
  "address line 2": address?.line2,
  "city": address?.city,
  "state": address?.state,
  "postal code": address?.postalCode,
  "country": address?.country,
  "bank name": bankAccount?.bank,
  "bank branch": bankAccount?.branch_code,
  "account type": bankAccount?.account_type,
  "currency": bankAccount?.currency,
  "account number": bankAccount?.bank_account_no,
  "ID document": idDocument,
  "evidence": evidence
    ?.map((row) => [row.fileKey, row.documentType, row.issuingCountry].join(" "))
    .join(" "),
})

export const createUpgradeRequest = async (
  accountId: AccountId,
  input: UpgradeRequest,
): Promise<UpgradeStatusResponse | ApplicationError> => {
  const accountsRepo = AccountsRepository()
  const usersRepo = UsersRepository()

  const account = await accountsRepo.findById(accountId)
  if (account instanceof Error) return account

  // Before anything is written: closing the pending requests comes further down.
  const text = freeText(input)
  const refused = Object.keys(text).filter((field) => hasMarkup(text[field]))
  if (refused.length > 0) {
    // Fired, not awaited.
    if (Object.values(text).some(isPlantedCode)) {
      recordAbuseStrike({ accountId, reason: AbuseStrikeReasons.plantedCode })
    }
    return new ValidationError(
      `Remove < >, double braces and code from: ${refused.join(", ")}`,
    )
  }

  const user = await usersRepo.findById(account.kratosUserId)
  if (user instanceof Error) return user

  const identity = await IdentityRepository().getIdentity(account.kratosUserId)
  if (identity instanceof Error) return identity

  const context = { account, user, kratos: identity }

  const prepared = prepareUpgradeEvidence({
    account,
    level: input.level as AccountLevel,
    evidence: input.evidence,
    idDocument: input.idDocument,
  })
  if (prepared instanceof Error) return prepared
  const { evidence, bridgeKycApproved } = prepared

  // The legacy field keeps carrying the first ID_FRONT key so the existing
  // reviewer screen and the public idDocument: Boolean resolver see it.
  const idDocument = input.idDocument || legacyIdDocumentKey(evidence)

  const pendingRequests = await ErpNext.getAccountUpgradeRequestList({
    username: SearchFilter.Eq(account.username),
    status: SearchFilter.Eq(RequestStatus.Pending),
  })
  if (pendingRequests instanceof UpgradeRequestQueryError) return pendingRequests

  const closeResp = await ErpNext.closeAccountUpgradeRequests(pendingRequests)
  if (closeResp instanceof SetDocTypeValueError) return closeResp

  const initialStatus = RequestStatus.Pending
  const req = await new AccountUpgradeRequest(
    "", // name - assigned by ERPNext
    account.username as Username,
    account.level,
    input.level as AccountLevel,
    initialStatus,
    input.fullName,
    user.phone as PhoneNumber,
    identity.email as EmailAddress,
    idDocument,
    input.address,
    input.terminalsRequested,
    input.bankAccount,
  ).validate(context)
  if (Array.isArray(req)) return new ValidationError(req)

  const bridgeSnapshot = await maybeSnapshotBridgeCustomer({
    account,
    evidence,
    bridgeKycApproved,
  })

  const requestResult = await ErpNext.postUpgradeRequest(req)
  if (requestResult instanceof Error) return requestResult

  await recordIdVerification({
    upgradeRequestName: requestResult.name,
    account,
    evidence,
    bridgeKycApproved,
    bridgeSnapshot,
  })

  notifyOpsEvent({
    flow: "upgrade",
    phase: "requested",
    status: "pending",
    accountId,
    meta: {
      requestId: requestResult.name,
      from: String(account.level),
      to: String(input.level),
    },
  })

  return { id: requestResult.name, status: initialStatus } as UpgradeStatusResponse
}
