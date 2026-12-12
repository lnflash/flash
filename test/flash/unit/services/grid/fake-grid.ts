import {
  GridApi,
  GridCardStatusUpdate,
  GridFundOptions,
  GridSandboxApi,
} from "@services/grid/api"
import { GridApiError, GridError, GridTimeoutError } from "@services/grid/errors"
import {
  GridAddress,
  GridAgreement,
  GridCard,
  GridCardCapabilities,
  GridCardEvent,
  GridCardStatus,
  GridCardTransaction,
  GridCardTransactionEvent,
  GridConsent,
  GridCreateCustomerRequest,
  GridCurrency,
  GridCustomer,
  GridEndUserTermsConsent,
  GridEvent,
  GridInternalAccount,
  GridKycLink,
  GridMerchant,
  GridMoney,
  GridPage,
  GridRevealResult,
  GridSimulateResult,
} from "@services/grid/types"

export type FakeGridOptions = {
  now: () => Date
  cardStartsAs?: GridCardStatus
}

export type RecordedCall = {
  method: keyof GridApi | keyof GridSandboxApi
  args: unknown[]
}

// The next fund answers: "rejected" a 400 without crediting; "timeoutAfterCredit" a timeout
// after crediting; "server" a 500 without crediting; "conflict" a 409 after crediting.
export type FundFailure = "rejected" | "timeoutAfterCredit" | "server" | "conflict"

export type RecordedFund = { key: string; description?: string }

export type FakeGrid = GridApi &
  GridSandboxApi & {
    calls: RecordedCall[]
    // Every fund request's key and description, in order, failed or not.
    funds: RecordedFund[]
    failNextFund: (kind: FundFailure) => void
    takeEvents: () => GridEvent[]
    activateCard: (id: string) => Promise<GridCard | GridError>
    failNextCreateCardAfterCommit: () => void
    // As the live sandbox does: a customer created after this call has no accounts for its
    // first `listCalls` account lists (Infinity: until releaseAccounts).
    delayAccounts: (listCalls: number) => void
    releaseAccounts: () => void
    // As the live sandbox does: a create for a platformCustomerId that already has a customer
    // answers 409 CONFLICT, whatever its idempotency key.
    refuseRepeatCreate: () => void
  }

const AGREEMENTS: GridAgreement[] = [
  {
    type: "LIGHTSPARK_END_USER_TERMS",
    version: "V1",
    url: "https://terms.test/end-user",
  },
  {
    type: "LIGHTSPARK_E_SIGN_CONSENT",
    version: "V1",
    url: "https://terms.test/e-sign",
  },
  {
    type: "LIGHTSPARK_PRIVACY_POLICY",
    version: "V1",
    url: "https://terms.test/privacy",
  },
]

type CurrencyCode = "USDT" | "USDC" | "USD" | "USDL"

const CURRENCIES: Record<CurrencyCode, GridCurrency> = {
  USDT: { code: "USDT", decimals: 6, name: "Tether", symbol: "usdt" },
  USDC: { code: "USDC", decimals: 6, name: "USD Coin", symbol: "usdc" },
  USD: { code: "USD", decimals: 2, name: "US Dollar", symbol: "$" },
  USDL: { code: "USDL", decimals: 6, name: "Lightspark USD", symbol: "USDL" },
}

const CARD_CAPABILITIES: GridCardCapabilities = {
  supports3dSecurePassword: false,
  supportsDigitalWalletTokenization: true,
  supportsPanReveal: true,
  supportsVelocityLimits: true,
}

const currencyView = (currency: GridCurrency): GridCurrency => {
  const copy: GridCurrency = { code: currency.code, decimals: currency.decimals }
  if (currency.name !== undefined) copy.name = currency.name
  if (currency.symbol !== undefined) copy.symbol = currency.symbol
  return copy
}

const moneyView = (amount: number, currency: GridCurrency): GridMoney => ({
  amount,
  currency: currencyView(currency),
})

const capabilitiesView = (c: GridCardCapabilities): GridCardCapabilities => ({
  supports3dSecurePassword: c.supports3dSecurePassword,
  supportsDigitalWalletTokenization: c.supportsDigitalWalletTokenization,
  supportsPanReveal: c.supportsPanReveal,
  supportsVelocityLimits: c.supportsVelocityLimits,
})

const addressView = (address: GridAddress): GridAddress => ({
  line1: address.line1,
  city: address.city,
  state: address.state,
  postalCode: address.postalCode,
  country: address.country,
})

const consentView = (consent: GridConsent): GridConsent => ({
  type: consent.type,
  termsVersion: consent.termsVersion,
  acceptedAt: consent.acceptedAt,
  ipAddress: consent.ipAddress,
  acceptanceMethod: consent.acceptanceMethod,
})

const endUserTermsFromConsent = (consent: GridConsent): GridEndUserTermsConsent => ({
  termsVersion: consent.termsVersion,
  acceptedAt: consent.acceptedAt,
  ipAddress: consent.ipAddress,
  acceptanceMethod: consent.acceptanceMethod,
})

const endUserTermsView = (consent: GridEndUserTermsConsent): GridEndUserTermsConsent => ({
  termsVersion: consent.termsVersion,
  acceptedAt: consent.acceptedAt,
  ipAddress: consent.ipAddress,
  acceptanceMethod: consent.acceptanceMethod,
})

const agreementView = (agreement: GridAgreement): GridAgreement => ({
  type: agreement.type,
  version: agreement.version,
  url: agreement.url,
})

const customerView = (customer: GridCustomer): GridCustomer => ({
  id: customer.id,
  platformCustomerId: customer.platformCustomerId,
  customerType: customer.customerType,
  fullName: customer.fullName,
  birthDate: customer.birthDate,
  nationality: customer.nationality,
  address: addressView(customer.address),
  idType: customer.idType,
  agreementConsents: customer.agreementConsents.map(consentView),
  endUserTermsConsent: endUserTermsView(customer.endUserTermsConsent),
  kycStatus: customer.kycStatus,
  isDeleted: customer.isDeleted,
  createdAt: customer.createdAt,
  updatedAt: customer.updatedAt,
})

const accountView = (account: GridInternalAccount): GridInternalAccount => {
  const cap = account.cardCapabilities
  if (cap !== undefined) {
    return {
      id: account.id,
      customerId: account.customerId,
      type: account.type,
      status: account.status,
      balance: moneyView(account.balance.amount, account.balance.currency),
      totalBalance: moneyView(account.totalBalance.amount, account.totalBalance.currency),
      cardCapabilities: capabilitiesView(cap),
      createdAt: account.createdAt,
      updatedAt: account.updatedAt,
    }
  }
  return {
    id: account.id,
    customerId: account.customerId,
    type: account.type,
    status: account.status,
    balance: moneyView(account.balance.amount, account.balance.currency),
    totalBalance: moneyView(account.totalBalance.amount, account.totalBalance.currency),
    createdAt: account.createdAt,
    updatedAt: account.updatedAt,
  }
}

const cardView = (card: GridCard): GridCard => ({
  id: card.id,
  customerId: card.customerId,
  status: card.status,
  brand: card.brand,
  form: card.form,
  currency: card.currency,
  last4: card.last4,
  expMonth: card.expMonth,
  expYear: card.expYear,
  fundingSource: card.fundingSource,
  pinStatus: card.pinStatus,
  cardCapabilities: capabilitiesView(card.cardCapabilities),
  maxNetworkRiskScore: card.maxNetworkRiskScore,
  createdAt: card.createdAt,
  updatedAt: card.updatedAt,
})

const merchantView = (merchant: GridMerchant): GridMerchant => {
  const copy: GridMerchant = {
    descriptor: merchant.descriptor,
    mcc: merchant.mcc,
    country: merchant.country,
  }
  if (merchant.city !== undefined) copy.city = merchant.city
  if (merchant.state !== undefined) copy.state = merchant.state
  return copy
}

const transactionView = (transaction: GridCardTransaction): GridCardTransaction => {
  if (transaction.cardDeclinedReason !== undefined) {
    return {
      id: transaction.id,
      cardId: transaction.cardId,
      customerId: transaction.customerId,
      platformCustomerId: transaction.platformCustomerId,
      accountId: transaction.accountId,
      type: transaction.type,
      status: transaction.status,
      direction: transaction.direction,
      merchant: merchantView(transaction.merchant),
      description: transaction.description,
      authorizedAmount: moneyView(
        transaction.authorizedAmount.amount,
        transaction.authorizedAmount.currency,
      ),
      fees: [],
      cardDeclinedReason: transaction.cardDeclinedReason,
      issuerTransactionToken: transaction.issuerTransactionToken,
      authorizedAt: transaction.authorizedAt,
      createdAt: transaction.createdAt,
      updatedAt: transaction.updatedAt,
    }
  }
  return {
    id: transaction.id,
    cardId: transaction.cardId,
    customerId: transaction.customerId,
    platformCustomerId: transaction.platformCustomerId,
    accountId: transaction.accountId,
    type: transaction.type,
    status: transaction.status,
    direction: transaction.direction,
    merchant: merchantView(transaction.merchant),
    description: transaction.description,
    authorizedAmount: moneyView(
      transaction.authorizedAmount.amount,
      transaction.authorizedAmount.currency,
    ),
    fees: [],
    issuerTransactionToken: transaction.issuerTransactionToken,
    authorizedAt: transaction.authorizedAt,
    createdAt: transaction.createdAt,
    updatedAt: transaction.updatedAt,
  }
}

type IdKind = "Customer" | "InternalAccount" | "Card" | "Transaction" | "Webhook"

const pageOf = <T>(
  data: T[],
  hasMore: boolean,
  totalCount: number,
  nextCursor: string,
): GridPage<T> => {
  if (hasMore) {
    return { data, hasMore: true, totalCount, nextCursor }
  }
  return { data, hasMore: false, totalCount }
}

export const createFakeGrid = (options: FakeGridOptions): FakeGrid => {
  const { now } = options
  const cardStartsAs = options.cardStartsAs ?? "ACTIVE"
  const calls: RecordedCall[] = []
  const events: GridEvent[] = []
  const customers = new Map<string, GridCustomer>()
  const cards = new Map<string, GridCard>()
  const accounts: GridInternalAccount[] = []
  const transactions: GridCardTransaction[] = []
  const customerKeys = new Map<string, GridCustomer>()
  const cardKeys = new Map<string, GridCard>()
  const fundKeys = new Map<string, GridInternalAccount>()
  const funds: RecordedFund[] = []
  let nextFundFailure: FundFailure | undefined
  const counters: Record<IdKind, number> = {
    Customer: 0,
    InternalAccount: 0,
    Card: 0,
    Transaction: 0,
    Webhook: 0,
  }
  let tokenCounter = 0
  let lastStampMs: number | null = null
  let failNextCreateCard = false
  let accountDelay = 0
  let conflictOnRepeatCreate = false
  const hiddenAccountLists = new Map<string, number>()

  const stamp = (): string => {
    const current = now().getTime()
    const ms = lastStampMs === null || current > lastStampMs ? current : lastStampMs + 1
    lastStampMs = ms
    return new Date(ms).toISOString()
  }

  const nextId = (kind: IdKind): string => {
    counters[kind] += 1
    return `${kind}:00000000-0000-0000-0000-${String(counters[kind]).padStart(12, "0")}`
  }

  const nextToken = (): string => {
    tokenCounter += 1
    return `fake-issuer-token-${String(tokenCounter).padStart(4, "0")}`
  }

  const notFound = (): GridApiError =>
    new GridApiError({ status: 404, code: "NOT_FOUND", reason: "Not found" })

  const invalid = (reason: string): GridApiError =>
    new GridApiError({ status: 400, code: "INVALID_INPUT", reason })

  const conflict = (code: string, reason: string): GridApiError =>
    new GridApiError({ status: 409, code, reason })

  const accountType = (code: CurrencyCode): string => {
    if (code === "USD") return "INTERNAL_FIAT"
    if (code === "USDL") return "EMBEDDED_WALLET"
    return "INTERNAL_CRYPTO"
  }

  const makeAccount = (
    customerId: string,
    code: CurrencyCode,
    t: string,
  ): GridInternalAccount => {
    const id = nextId("InternalAccount")
    const type = accountType(code)
    if (code === "USD" || code === "USDL") {
      return {
        id,
        customerId,
        type,
        status: "ACTIVE",
        balance: moneyView(0, CURRENCIES[code]),
        totalBalance: moneyView(0, CURRENCIES[code]),
        cardCapabilities: capabilitiesView(CARD_CAPABILITIES),
        createdAt: t,
        updatedAt: t,
      }
    }
    return {
      id,
      customerId,
      type,
      status: "ACTIVE",
      balance: moneyView(0, CURRENCIES[code]),
      totalBalance: moneyView(0, CURRENCIES[code]),
      createdAt: t,
      updatedAt: t,
    }
  }

  const makeCard = (customerId: string, fundingSource: string, t: string): GridCard => {
    const created = now()
    return {
      id: nextId("Card"),
      customerId,
      status: cardStartsAs,
      brand: "VISA",
      form: "VIRTUAL",
      currency: "USD",
      last4: "1111",
      expMonth: 12,
      expYear: created.getFullYear() + 3,
      fundingSource,
      pinStatus: "NOT_SET",
      cardCapabilities: capabilitiesView(CARD_CAPABILITIES),
      maxNetworkRiskScore: null,
      createdAt: t,
      updatedAt: t,
    }
  }

  const cardWithStatus = (
    card: GridCard,
    status: GridCardStatus,
    t: string,
  ): GridCard => ({
    id: card.id,
    customerId: card.customerId,
    status,
    brand: card.brand,
    form: card.form,
    currency: card.currency,
    last4: card.last4,
    expMonth: card.expMonth,
    expYear: card.expYear,
    fundingSource: card.fundingSource,
    pinStatus: card.pinStatus,
    cardCapabilities: capabilitiesView(card.cardCapabilities),
    maxNetworkRiskScore: card.maxNetworkRiskScore,
    createdAt: card.createdAt,
    updatedAt: t,
  })

  const accountWithBalances = (
    account: GridInternalAccount,
    balanceAmount: number,
    totalBalanceAmount: number,
    t: string,
  ): GridInternalAccount => {
    const cap = account.cardCapabilities
    if (cap !== undefined) {
      return {
        id: account.id,
        customerId: account.customerId,
        type: account.type,
        status: account.status,
        balance: moneyView(balanceAmount, account.balance.currency),
        totalBalance: moneyView(totalBalanceAmount, account.totalBalance.currency),
        cardCapabilities: capabilitiesView(cap),
        createdAt: account.createdAt,
        updatedAt: t,
      }
    }
    return {
      id: account.id,
      customerId: account.customerId,
      type: account.type,
      status: account.status,
      balance: moneyView(balanceAmount, account.balance.currency),
      totalBalance: moneyView(totalBalanceAmount, account.totalBalance.currency),
      createdAt: account.createdAt,
      updatedAt: t,
    }
  }

  const replaceAccount = (account: GridInternalAccount): void => {
    const index = accounts.findIndex((candidate) => candidate.id === account.id)
    if (index >= 0) accounts[index] = account
  }

  const pushCardEvent = (card: GridCard, t: string): void => {
    const event: GridCardEvent = {
      id: nextId("Webhook"),
      type: "CARD.STATUS_CHANGE",
      timestamp: t,
      data: cardView(card),
    }
    events.push(event)
  }

  const makeTransaction = (
    card: GridCard,
    customer: GridCustomer,
    args: { amountCents: number; descriptor: string; mcc: string },
    status: "AUTHORIZED" | "DECLINED",
    reason: string | undefined,
    t: string,
    token: string,
  ): GridCardTransaction => {
    if (reason !== undefined) {
      return {
        id: nextId("Transaction"),
        cardId: card.id,
        customerId: customer.id,
        platformCustomerId: customer.platformCustomerId,
        accountId: card.fundingSource,
        type: "CARD",
        status,
        direction: "DEBIT",
        merchant: {
          descriptor: args.descriptor,
          mcc: args.mcc,
          country: "US",
          city: "NEW YORK",
          state: "NY",
        },
        description: args.descriptor,
        authorizedAmount: moneyView(args.amountCents, CURRENCIES.USD),
        fees: [],
        cardDeclinedReason: reason,
        issuerTransactionToken: token,
        authorizedAt: t,
        createdAt: t,
        updatedAt: t,
      }
    }
    return {
      id: nextId("Transaction"),
      cardId: card.id,
      customerId: customer.id,
      platformCustomerId: customer.platformCustomerId,
      accountId: card.fundingSource,
      type: "CARD",
      status,
      direction: "DEBIT",
      merchant: {
        descriptor: args.descriptor,
        mcc: args.mcc,
        country: "US",
        city: "NEW YORK",
        state: "NY",
      },
      description: args.descriptor,
      authorizedAmount: moneyView(args.amountCents, CURRENCIES.USD),
      fees: [],
      issuerTransactionToken: token,
      authorizedAt: t,
      createdAt: t,
      updatedAt: t,
    }
  }

  const getAgreements = async (): Promise<GridAgreement[] | GridError> => {
    calls.push({ method: "getAgreements", args: [] })
    return AGREEMENTS.map(agreementView)
  }

  const createCustomer = async (
    req: GridCreateCustomerRequest,
    idempotencyKey: string,
  ): Promise<GridCustomer | GridError> => {
    calls.push({ method: "createCustomer", args: [req, idempotencyKey] })
    if (
      conflictOnRepeatCreate &&
      Array.from(customers.values()).some(
        (customer) => customer.platformCustomerId === req.platformCustomerId,
      )
    ) {
      return conflict("CONFLICT", "A customer with that platformCustomerId exists")
    }
    const stored = customerKeys.get(idempotencyKey)
    if (stored !== undefined) return customerView(stored)
    const email = req.email
    if (typeof email !== "string" || email.length === 0) {
      return invalid("An email is required")
    }
    if (email.endsWith("@example.com")) {
      return invalid("Example email addresses are not accepted")
    }
    const consents = req.agreementConsents
    if (!Array.isArray(consents) || consents.length === 0) {
      return invalid("Agreement consents are required")
    }
    const terms = consents.find((consent) => consent.type === "LIGHTSPARK_END_USER_TERMS")
    if (terms === undefined) {
      return invalid("The end-user terms consent is required")
    }
    const t = stamp()
    const customer: GridCustomer = {
      id: nextId("Customer"),
      platformCustomerId: req.platformCustomerId,
      customerType: req.customerType,
      fullName: req.fullName,
      birthDate: req.birthDate,
      nationality: req.nationality,
      address: addressView(req.address),
      idType: req.idType,
      agreementConsents: consents.map(consentView),
      endUserTermsConsent: endUserTermsFromConsent(terms),
      kycStatus: "APPROVED",
      isDeleted: false,
      createdAt: t,
      updatedAt: t,
    }
    customers.set(customer.id, customer)
    customerKeys.set(idempotencyKey, customer)
    if (accountDelay > 0) hiddenAccountLists.set(customer.id, accountDelay)
    const codes: CurrencyCode[] = ["USDT", "USDC", "USD", "USDL"]
    for (const code of codes) {
      accounts.push(makeAccount(customer.id, code, t))
    }
    return customerView(customer)
  }

  const getCustomer = async (customerId: string): Promise<GridCustomer | GridError> => {
    calls.push({ method: "getCustomer", args: [customerId] })
    const customer = customers.get(customerId)
    if (customer === undefined) return notFound()
    return customerView(customer)
  }

  const listCustomersByPlatformId = async (
    platformCustomerId: string,
  ): Promise<GridPage<GridCustomer> | GridError> => {
    calls.push({ method: "listCustomersByPlatformId", args: [platformCustomerId] })
    const rows = Array.from(customers.values())
      .filter((customer) => customer.platformCustomerId === platformCustomerId)
      .map(customerView)
    return pageOf(rows, false, rows.length, "")
  }

  const createKycLink = async (customerId: string): Promise<GridKycLink | GridError> => {
    calls.push({ method: "createKycLink", args: [customerId] })
    const customer = customers.get(customerId)
    if (customer === undefined) return notFound()
    const link: GridKycLink = {
      kycUrl: "https://kyc.test/link",
      expiresAt: new Date(now().getTime() + 5 * 60 * 1000).toISOString(),
    }
    return link
  }

  const listInternalAccounts = async (args: {
    customerId: string
  }): Promise<GridPage<GridInternalAccount> | GridError> => {
    calls.push({ method: "listInternalAccounts", args: [args] })
    const customer = customers.get(args.customerId)
    if (customer === undefined) return notFound()
    const hidden = hiddenAccountLists.get(args.customerId) ?? 0
    if (hidden > 0) {
      hiddenAccountLists.set(args.customerId, hidden - 1)
      return pageOf([], false, 0, "")
    }
    const rows = accounts
      .filter((account) => account.customerId === args.customerId)
      .map(accountView)
    return pageOf(rows, false, rows.length, "")
  }

  const createCard = async (
    args: { customerId: string; fundingSource: string },
    idempotencyKey: string,
  ): Promise<GridCard | GridError> => {
    calls.push({ method: "createCard", args: [args, idempotencyKey] })
    const stored = cardKeys.get(idempotencyKey)
    if (stored !== undefined) return cardView(stored)
    const customer = customers.get(args.customerId)
    if (customer === undefined) {
      return invalid("The customer or funding source is not valid")
    }
    const funding = accounts.find(
      (account) =>
        account.id === args.fundingSource &&
        account.customerId === customer.id &&
        account.type === "INTERNAL_FIAT" &&
        account.balance.currency.code === "USD",
    )
    if (funding === undefined) {
      return invalid("The customer or funding source is not valid")
    }
    const t = stamp()
    const card = makeCard(args.customerId, args.fundingSource, t)
    cards.set(card.id, card)
    cardKeys.set(idempotencyKey, card)
    if (failNextCreateCard) {
      failNextCreateCard = false
      return new GridTimeoutError("Card creation timed out after commit")
    }
    return cardView(card)
  }

  const getCard = async (cardId: string): Promise<GridCard | GridError> => {
    calls.push({ method: "getCard", args: [cardId] })
    const card = cards.get(cardId)
    if (card === undefined) return notFound()
    return cardView(card)
  }

  const listCards = async (args: {
    customerId: string
    limit: number
  }): Promise<GridPage<GridCard> | GridError> => {
    calls.push({ method: "listCards", args: [args] })
    if (!customers.has(args.customerId)) return notFound()
    const rows = Array.from(cards.values())
      .filter((card) => card.customerId === args.customerId)
      .reverse()
    const limit = args.limit > 0 ? args.limit : 0
    const data = rows.slice(0, limit).map(cardView)
    return pageOf(data, data.length < rows.length, rows.length, String(data.length))
  }

  const updateCardStatus = async (
    cardId: string,
    update: GridCardStatusUpdate,
  ): Promise<GridCard | GridError> => {
    calls.push({ method: "updateCardStatus", args: [cardId, update] })
    const card = cards.get(cardId)
    if (card === undefined) return notFound()
    const current = card.status
    const target = update.status
    if (current === "CLOSED") {
      return conflict("CARD_ALREADY_CLOSED", "The card is already closed")
    }
    if (
      current === "PROCESSING" ||
      current === "PENDING_KYC" ||
      current === "PENDING_AUTH"
    ) {
      return conflict("INVALID_STATE_TRANSITION", "That status transition is not allowed")
    }
    if (current === target) {
      return conflict("INVALID_STATE_TRANSITION", "That status transition is not allowed")
    }
    const t = stamp()
    const next = cardWithStatus(card, target, t)
    cards.set(cardId, next)
    pushCardEvent(next, t)
    return cardView(next)
  }

  const activateCard = async (id: string): Promise<GridCard | GridError> => {
    const card = cards.get(id)
    if (card === undefined) return notFound()
    if (card.status !== "PROCESSING") {
      return new GridError("Only a PROCESSING card can be activated")
    }
    const t = stamp()
    const next = cardWithStatus(card, "ACTIVE", t)
    cards.set(id, next)
    pushCardEvent(next, t)
    return cardView(next)
  }

  const revealCard = async (cardId: string): Promise<GridRevealResult | GridError> => {
    calls.push({ method: "revealCard", args: [cardId] })
    const card = cards.get(cardId)
    if (card === undefined) return notFound()
    const result: GridRevealResult = {
      panEmbedUrl: "data:text/html,4111 1111 1111 1111 TEST",
      expiresAt: new Date(now().getTime() + 5 * 60 * 1000).toISOString(),
    }
    return result
  }

  const listCardTransactions = async (args: {
    cardId: string
    limit: number
    cursor?: string
  }): Promise<GridPage<GridCardTransaction> | GridError> => {
    calls.push({ method: "listCardTransactions", args: [args] })
    const card = cards.get(args.cardId)
    if (card === undefined) return notFound()
    const forCard = transactions.filter(
      (transaction) => transaction.cardId === args.cardId,
    )
    const newestFirst = forCard.slice().reverse()
    const totalCount = newestFirst.length
    const parsed = args.cursor === undefined ? 0 : Number(args.cursor)
    const start = Number.isInteger(parsed) && parsed > 0 ? parsed : 0
    const limit = args.limit > 0 ? args.limit : 0
    const rows = newestFirst.slice(start, start + limit).map(transactionView)
    const hasMore = start + rows.length < totalCount
    return pageOf(rows, hasMore, totalCount, String(start + rows.length))
  }

  const fundInternalAccount = async (
    accountId: string,
    amountCents: number,
    idempotencyKey: string,
    options: GridFundOptions = {},
  ): Promise<GridInternalAccount | GridError> => {
    calls.push({
      method: "fundInternalAccount",
      args: [accountId, amountCents, idempotencyKey],
    })
    funds.push({ key: idempotencyKey, description: options.description })
    const failure = nextFundFailure
    nextFundFailure = undefined
    if (failure === "rejected")
      return invalid("That funding amount or account is not valid")
    if (failure === "server") {
      return new GridApiError({
        status: 500,
        code: "INTERNAL_ERROR",
        reason: "Server error",
      })
    }
    const funded = await fundOnce(accountId, amountCents, idempotencyKey)
    if (funded instanceof Error) return funded
    if (failure === "timeoutAfterCredit") {
      return new GridTimeoutError("Grid API timed out on POST fund")
    }
    if (failure === "conflict") return conflict("CONFLICT", "Conflict")
    return funded
  }

  const fundOnce = async (
    accountId: string,
    amountCents: number,
    idempotencyKey: string,
  ): Promise<GridInternalAccount | GridError> => {
    const account = accounts.find((candidate) => candidate.id === accountId)
    if (account === undefined) return notFound()
    const stored = fundKeys.get(idempotencyKey)
    if (stored !== undefined) return accountView(stored)
    const valid =
      account.type === "INTERNAL_FIAT" &&
      account.balance.currency.code === "USD" &&
      amountCents >= 1 &&
      amountCents <= 100000
    if (!valid) return invalid("That funding amount or account is not valid")
    const t = stamp()
    const next = accountWithBalances(
      account,
      account.balance.amount + amountCents,
      account.totalBalance.amount + amountCents,
      t,
    )
    replaceAccount(next)
    fundKeys.set(idempotencyKey, next)
    return accountView(next)
  }

  const simulateAuthorization = async (
    cardId: string,
    args: { amountCents: number; descriptor: string; mcc: string },
  ): Promise<GridSimulateResult | GridError> => {
    calls.push({ method: "simulateAuthorization", args: [cardId, args] })
    const card = cards.get(cardId)
    if (card === undefined) return notFound()
    if (args.descriptor.length > 25) {
      return invalid("The descriptor is too long")
    }
    const customer = customers.get(card.customerId)
    if (customer === undefined) return notFound()
    const t = stamp()
    const token = nextToken()
    let status: "AUTHORIZED" | "DECLINED"
    let reason: string | undefined
    const funding = accounts.find((account) => account.id === card.fundingSource)
    if (args.descriptor.endsWith("002")) {
      status = "DECLINED"
      reason = "INSUFFICIENT_FUNDS"
    } else if (args.descriptor.endsWith("003")) {
      status = "DECLINED"
      reason = "CARD_NOT_ACTIVE"
    } else if (funding !== undefined && args.amountCents <= funding.balance.amount) {
      status = "AUTHORIZED"
      reason = undefined
      const next = accountWithBalances(
        funding,
        funding.balance.amount - args.amountCents,
        funding.totalBalance.amount,
        t,
      )
      replaceAccount(next)
    } else {
      status = "DECLINED"
      reason = "INSUFFICIENT_FUNDS"
    }
    const transaction = makeTransaction(card, customer, args, status, reason, t, token)
    transactions.push(transaction)
    const eventType =
      status === "AUTHORIZED"
        ? "CARD_TRANSACTION.AUTHORIZED"
        : "CARD_TRANSACTION.DECLINED"
    const event: GridCardTransactionEvent = {
      id: nextId("Webhook"),
      type: eventType,
      timestamp: t,
      data: transactionView(transaction),
    }
    events.push(event)
    const result: GridSimulateResult = { issuerTransactionToken: token }
    return result
  }

  const takeEvents = (): GridEvent[] => {
    const taken = events.slice()
    events.length = 0
    return taken
  }

  const failNextCreateCardAfterCommit = (): void => {
    failNextCreateCard = true
  }

  const fake: FakeGrid = {
    calls,
    funds,
    failNextFund: (kind: FundFailure) => {
      nextFundFailure = kind
    },
    takeEvents,
    activateCard,
    failNextCreateCardAfterCommit,
    delayAccounts: (listCalls: number) => {
      accountDelay = listCalls
    },
    releaseAccounts: () => {
      accountDelay = 0
      hiddenAccountLists.clear()
    },
    refuseRepeatCreate: () => {
      conflictOnRepeatCreate = true
    },
    getAgreements,
    createCustomer,
    getCustomer,
    listCustomersByPlatformId,
    createKycLink,
    listInternalAccounts,
    createCard,
    getCard,
    listCards,
    updateCardStatus,
    revealCard,
    listCardTransactions,
    fundInternalAccount,
    simulateAuthorization,
  }
  return fake
}
