import { checkPlainText } from "@app/accounts/check-plain-text"
import { GridConfig } from "@config"
import { effectiveAccountLevel } from "@domain/accounts"
import { gridApi } from "@services/grid"
import { GridApi } from "@services/grid/api"
import {
  GridApiError,
  GridInvalidInputError,
  GridNotReadyError,
  GridTermsOutdatedError,
  GridUnavailableError,
} from "@services/grid/errors"
import {
  GridConsent,
  GridCreateCustomerRequest,
  GridCustomer,
} from "@services/grid/types"
import { createCardholder } from "@services/mongoose/grid-cardholders"

import {
  checkEnabled,
  findDollarAccountId,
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

// The provider adds a new customer's accounts a moment after the create answers. These
// pauses (3 seconds in all) cover the normal case, so the first tap usually ends READY; when
// they do not, the row is saved without the account and the next state read, issue or test
// money finds it (`dollarAccountIdOf`).
export const DOLLAR_ACCOUNT_WAITS_MS = [500, 1000, 1500]

const sleepFor = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

// Undefined when the account is still missing after the waits or a read failed: neither
// stops the start.
export const waitForDollarAccountId = async (
  customerId: string,
  sleep: (ms: number) => Promise<void>,
): Promise<string | undefined> => {
  for (const pause of [0, ...DOLLAR_ACCOUNT_WAITS_MS]) {
    if (pause > 0) await sleep(pause)
    const found = await findDollarAccountId(customerId)
    if (typeof found === "string") return found
  }
  return undefined
}

// The provider refuses a second create for the same platformCustomerId with 409 (its
// idempotency key does not replay the first answer). A start that created the customer but
// saved no row is finished by adopting that customer: only one whose platformCustomerId is
// exactly this account's id, and only when there is exactly one.
export const createOrAdoptCustomer = async ({
  api,
  request,
  accountId,
}: {
  api: GridApi
  request: GridCreateCustomerRequest
  accountId: string
}): Promise<{ customer: GridCustomer; adopted: boolean } | Error> => {
  const created = await api.createCustomer(request, customerIdempotencyKey(accountId))
  if (!(created instanceof GridApiError && created.status === 409)) {
    return created instanceof Error ? created : { customer: created, adopted: false }
  }

  const page = await api.listCustomersByPlatformId(accountId)
  if (page instanceof Error) return page
  const matches = page.data.filter(
    (customer) =>
      customer.platformCustomerId === accountId && customer.isDeleted !== true,
  )
  if (matches.length !== 1) {
    virtualCardLogger.warn(
      { accountId, outcome: "customer-not-adopted", matches: matches.length },
      "virtual card",
    )
    return new GridUnavailableError("No single existing customer to adopt")
  }
  const customer = matches[0]
  virtualCardLogger.info({ accountId, outcome: "customer-adopted" }, "virtual card")
  if (customer.fullName !== request.fullName) {
    virtualCardLogger.warn({ accountId, outcome: "adopted-name-differs" }, "virtual card")
  }
  return { customer, adopted: true }
}

export const startVirtualCard = async ({
  account,
  legalName,
  termsVersion,
  acceptTerms,
  ip,
  now = () => new Date(),
  sleep = sleepFor,
}: {
  account: Account
  legalName: string
  termsVersion: string
  acceptTerms: boolean
  ip: string | undefined
  now?: () => Date
  sleep?: (ms: number) => Promise<void>
}): Promise<VirtualCardState | Error> => {
  const enabled = checkEnabled()
  if (enabled instanceof Error) return enabled
  if (effectiveAccountLevel(account.level) < GridConfig.minAccountLevel) {
    return new GridNotReadyError("The account level is too low")
  }
  if (acceptTerms !== true)
    return new GridInvalidInputError("The terms were not accepted")
  const name = normalizeLegalName(legalName)
  if (name === undefined) return new GridInvalidInputError("The name is not valid")
  const plain = checkPlainText(account.id, { "legal name": name })
  if (plain instanceof Error) return plain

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
    const result = await createOrAdoptCustomer({ api, request, accountId: account.id })
    if (result instanceof Error) return result
    const { customer, adopted } = result
    // An adopted customer keeps the consents the provider recorded on the first attempt,
    // so our record and the provider's agree.
    const consents =
      adopted && (customer.agreementConsents?.length ?? 0) > 0
        ? customer.agreementConsents
        : request.agreementConsents

    // The row is saved once the customer exists, with or without the dollar account: a
    // start that saved nothing would leave a customer only a retry could find.
    const internalAccountId = await waitForDollarAccountId(customer.id, sleep)
    const saved = await createCardholder({
      accountId: account.id,
      customerId: customer.id,
      internalAccountId,
      kycStatus: customer.kycStatus,
      consents: consents.map((consent) => ({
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
