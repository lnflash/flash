import { GridConfig } from "@config"
import { gridApi } from "@services/grid"
import {
  GridInvalidInputError,
  GridNotReadyError,
  GridTermsOutdatedError,
  GridUnavailableError,
} from "@services/grid/errors"
import { GridConsent, GridCreateCustomerRequest } from "@services/grid/types"
import { createCardholder } from "@services/mongoose/grid-cardholders"

import {
  checkEnabled,
  findUsdAccount,
  loadCardholder,
  virtualCardLogger,
  withCardLock,
} from "./common"
import { customerEmail } from "./email"
import { VirtualCardState, buildVirtualCardState } from "./get-state"
import { VirtualCardCurrentTerms, currentTerms } from "./terms"

const ACCEPTANCE_METHOD = "CLICK_TO_ACCEPT"

// Two words or more, 2 to 100 characters once spaces are collapsed. Undefined when invalid.
export const normalizeLegalName = (legalName: string): string | undefined => {
  if (typeof legalName !== "string") return undefined
  const name = legalName.trim().replace(/\s+/g, " ")
  if (name.length < 2 || name.length > 100) return undefined
  if (name.split(" ").length < 2) return undefined
  return name
}

// The probe's accepted body (runs/probe/customer.json), key for key. This job collects no
// real identity data: everything but the name, email, consents and IP is the configured test
// identity.
export const buildCreateCustomerRequest = ({
  accountId,
  legalName,
  email,
  terms,
  ip,
  acceptedAt,
  testIdentity,
}: {
  accountId: string
  legalName: string
  email: string
  terms: VirtualCardCurrentTerms
  ip: string
  acceptedAt: string
  testIdentity: GridConfig["testIdentity"]
}): GridCreateCustomerRequest => ({
  platformCustomerId: accountId,
  customerType: "INDIVIDUAL",
  fullName: legalName,
  birthDate: testIdentity.birthDate,
  nationality: testIdentity.country,
  address: {
    line1: testIdentity.addressLine1,
    city: testIdentity.city,
    state: testIdentity.state,
    postalCode: testIdentity.postalCode,
    country: testIdentity.country,
  },
  idType: testIdentity.idType,
  identifier: testIdentity.identifier,
  countryOfIssuance: testIdentity.country,
  agreementConsents: terms.documents.map(
    (document): GridConsent => ({
      type: document.type,
      termsVersion: document.version,
      acceptedAt,
      ipAddress: ip,
      acceptanceMethod: ACCEPTANCE_METHOD,
    }),
  ),
  email,
})

export const customerIdempotencyKey = (accountId: string) => `flash-cust-${accountId}`

export const startVirtualCard = async ({
  account,
  legalName,
  termsVersion,
  acceptTerms,
  ip,
  now = () => new Date(),
}: {
  account: Account
  legalName: string
  termsVersion: string
  acceptTerms: boolean
  ip: string | undefined
  now?: () => Date
}): Promise<VirtualCardState | Error> => {
  const enabled = checkEnabled()
  if (enabled instanceof Error) return enabled
  if (account.level < GridConfig.minAccountLevel) {
    return new GridNotReadyError("The account level is too low")
  }
  if (acceptTerms !== true)
    return new GridInvalidInputError("The terms were not accepted")
  const name = normalizeLegalName(legalName)
  if (name === undefined) return new GridInvalidInputError("The name is not valid")

  const started = await withCardLock(account.id, async (): Promise<true | Error> => {
    const existing = await loadCardholder(account.id)
    if (existing instanceof Error) return existing
    if (existing !== undefined) return new GridNotReadyError("Already started")

    const api = gridApi()
    const terms = await currentTerms(api)
    if (terms instanceof Error) return terms
    if (termsVersion !== terms.version) {
      return new GridTermsOutdatedError("The terms changed")
    }
    // The consent record needs the caller's IP; a request without one is an infrastructure
    // fault, not the user's.
    if (typeof ip !== "string" || ip.length === 0) {
      return new GridUnavailableError("No client address")
    }

    const request = buildCreateCustomerRequest({
      accountId: account.id,
      legalName: name,
      email: await customerEmail(account),
      terms,
      ip,
      acceptedAt: now().toISOString(),
      testIdentity: GridConfig.testIdentity,
    })
    const customer = await api.createCustomer(request, customerIdempotencyKey(account.id))
    if (customer instanceof Error) return customer

    const accounts = await api.listInternalAccounts({ customerId: customer.id })
    if (accounts instanceof Error) return accounts
    const usd = findUsdAccount(accounts)
    if (usd === undefined) return new GridUnavailableError("No dollar account")

    const saved = await createCardholder({
      accountId: account.id,
      customerId: customer.id,
      internalAccountId: usd.id,
      kycStatus: customer.kycStatus,
      consents: request.agreementConsents.map((consent) => ({
        type: consent.type,
        termsVersion: consent.termsVersion,
        acceptedAt: new Date(consent.acceptedAt),
        ipAddress: consent.ipAddress,
        method: consent.acceptanceMethod,
      })),
    })
    if (saved instanceof Error) return saved
    return true
  })
  if (started instanceof Error) {
    virtualCardLogger.warn(
      { accountId: account.id, outcome: "start-refused", errorName: started.name },
      "virtual card",
    )
    return started
  }
  virtualCardLogger.info({ accountId: account.id, outcome: "started" }, "virtual card")
  return buildVirtualCardState(account)
}
