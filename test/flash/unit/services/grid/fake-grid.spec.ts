import { readFileSync } from "fs"
import path from "path"

import { GridApiError, GridError, GridTimeoutError } from "@services/grid/errors"
import {
  GridCard,
  GridCardStatus,
  GridCreateCustomerRequest,
  GridCustomer,
  GridInternalAccount,
  GridPage,
} from "@services/grid/types"

import { createFakeGrid, FakeGrid } from "./fake-grid"

const fixture = (name: string): unknown =>
  JSON.parse(readFileSync(path.join(__dirname, "fixtures", name), "utf8"))

const fixtureRecord = (name: string): Record<string, unknown> =>
  fixture(name) as Record<string, unknown>

const fixtureRows = (name: string, key: string): Record<string, unknown>[] => {
  const value = fixtureRecord(name)[key]
  if (!Array.isArray(value)) return []
  return value.filter(
    (row): row is Record<string, unknown> =>
      typeof row === "object" && row !== null && !Array.isArray(row),
  )
}

const now = (): Date => new Date("2026-12-11T00:00:00.000Z")

const idFor = (kind: string, n: number): string =>
  `${kind}:00000000-0000-0000-0000-${String(n).padStart(12, "0")}`

const request: GridCreateCustomerRequest = {
  platformCustomerId: "flash-account-0001",
  customerType: "INDIVIDUAL",
  fullName: "Ada Q Cardholder",
  email: "card-holder-7c1@getflash.io",
  birthDate: "1990-01-15",
  nationality: "US",
  address: {
    line1: "100 Test Street",
    city: "Miami",
    state: "FL",
    postalCode: "33101",
    country: "US",
  },
  idType: "SSN",
  identifier: "123-45-6789",
  countryOfIssuance: "US",
  agreementConsents: [
    {
      type: "LIGHTSPARK_END_USER_TERMS",
      termsVersion: "V1",
      acceptedAt: "2026-12-11T04:56:11Z",
      ipAddress: "203.0.113.77",
      acceptanceMethod: "CLICK_TO_ACCEPT",
    },
    {
      type: "LIGHTSPARK_E_SIGN_CONSENT",
      termsVersion: "V1",
      acceptedAt: "2026-12-11T04:56:11Z",
      ipAddress: "203.0.113.77",
      acceptanceMethod: "CLICK_TO_ACCEPT",
    },
    {
      type: "LIGHTSPARK_PRIVACY_POLICY",
      termsVersion: "V1",
      acceptedAt: "2026-12-11T04:56:11Z",
      ipAddress: "203.0.113.77",
      acceptanceMethod: "CLICK_TO_ACCEPT",
    },
  ],
}

const withoutEmail = (): GridCreateCustomerRequest => {
  const copy = { ...request } as Record<string, unknown>
  delete copy.email
  return copy as unknown as GridCreateCustomerRequest
}

const expectOk = <T>(value: T | GridError): T => {
  if (value instanceof Error) throw value
  return value
}

const errorCode = (value: unknown): string | null =>
  value instanceof GridApiError ? value.code : null

const usdAccountOf = (page: GridPage<GridInternalAccount>): GridInternalAccount => {
  const account = page.data.find((row) => row.balance.currency.code === "USD")
  if (account === undefined) throw new Error("no USD account")
  return account
}

const readUsd = async (
  fake: FakeGrid,
  customerId: string,
): Promise<GridInternalAccount> => {
  const page = expectOk(await fake.listInternalAccounts({ customerId }))
  return usdAccountOf(page)
}

type Setup = {
  fake: FakeGrid
  customer: GridCustomer
  card: GridCard
  usdId: string
}

const setupFunded = async (
  amountCents: number,
  cardStartsAs: GridCardStatus = "ACTIVE",
): Promise<Setup> => {
  const fake = createFakeGrid({ now, cardStartsAs })
  const customer = expectOk(await fake.createCustomer(request, "customer-key"))
  const accounts = expectOk(await fake.listInternalAccounts({ customerId: customer.id }))
  const usd = usdAccountOf(accounts)
  const card = expectOk(
    await fake.createCard({ customerId: customer.id, fundingSource: usd.id }, "card-key"),
  )
  if (amountCents > 0)
    expectOk(await fake.fundInternalAccount(usd.id, amountCents, "fund-key"))
  return { fake, customer, card, usdId: usd.id }
}

const setupCard = async (status: GridCardStatus): Promise<Setup> => {
  const fake = createFakeGrid({ now, cardStartsAs: status })
  const customer = expectOk(await fake.createCustomer(request, "customer-key"))
  const accounts = expectOk(await fake.listInternalAccounts({ customerId: customer.id }))
  const usd = usdAccountOf(accounts)
  const card = expectOk(
    await fake.createCard({ customerId: customer.id, fundingSource: usd.id }, "card-key"),
  )
  return { fake, customer, card, usdId: usd.id }
}

type ValueKind = "string" | "number" | "boolean" | "null" | "array" | "object"

const kindOf = (value: unknown): ValueKind => {
  if (value === null) return "null"
  if (Array.isArray(value)) return "array"
  if (typeof value === "string") return "string"
  if (typeof value === "number") return "number"
  if (typeof value === "boolean") return "boolean"
  return "object"
}

const rowValue = (row: Record<string, unknown>, dotted: string): unknown =>
  dotted.split(".").reduce<unknown>((current, part) => {
    if (typeof current !== "object" || current === null || Array.isArray(current)) {
      return undefined
    }
    return (current as Record<string, unknown>)[part]
  }, row)

const selectFixtureRow = (
  fakeRow: Record<string, unknown>,
  fixtureRowsIn: Record<string, unknown>[],
  discriminant: string | undefined,
): Record<string, unknown> | undefined => {
  if (discriminant === undefined) return fixtureRowsIn[0]
  const wanted = rowValue(fakeRow, discriminant)
  return fixtureRowsIn.find((row) => rowValue(row, discriminant) === wanted)
}

const arrayProblems = (
  fake: unknown,
  fixtureValue: unknown,
  at: string,
  discriminant: string | undefined,
): string[] => {
  if (!Array.isArray(fake) || !Array.isArray(fixtureValue)) {
    return [`${at}: expected two arrays`]
  }
  if (fake.length === 0 || fixtureValue.length === 0) {
    return fake.length === fixtureValue.length
      ? []
      : [`${at}: one array is empty and the other is not`]
  }
  const fixtureRowsIn = fixtureValue.filter(
    (row): row is Record<string, unknown> =>
      typeof row === "object" && row !== null && !Array.isArray(row),
  )
  const problems: string[] = []
  fake.forEach((row, index) => {
    if (typeof row !== "object" || row === null || Array.isArray(row)) {
      problems.push(`${at}[${index}]: the fake row is not an object`)
      return
    }
    const fakeRow = row as Record<string, unknown>
    const fixtureRow = selectFixtureRow(fakeRow, fixtureRowsIn, discriminant)
    if (fixtureRow === undefined) {
      problems.push(`${at}[${index}]: no fixture row with the same discriminant`)
      return
    }
    problems.push(...subsetProblems(fakeRow, fixtureRow, `${at}[${index}]`, discriminant))
  })
  return problems
}

const subsetProblems = (
  fake: unknown,
  fixtureValue: unknown,
  at: string,
  discriminant: string | undefined,
): string[] => {
  if (typeof fake !== "object" || fake === null || Array.isArray(fake)) {
    return [`${at}: the fake value is not an object`]
  }
  if (
    typeof fixtureValue !== "object" ||
    fixtureValue === null ||
    Array.isArray(fixtureValue)
  ) {
    return [`${at}: the fixture value is not an object`]
  }
  const fakeObject = fake as Record<string, unknown>
  const fixtureObject = fixtureValue as Record<string, unknown>
  const keys = Object.keys(fakeObject)
  if (keys.length === 0) return [`${at}: the object has no keys`]
  const problems: string[] = []
  for (const key of keys) {
    if (!(key in fixtureObject)) {
      problems.push(`${at}.${key}: not in the fixture`)
      continue
    }
    const fakeInner = fakeObject[key]
    const fixtureInner = fixtureObject[key]
    const fakeKind = kindOf(fakeInner)
    const fixtureKind = kindOf(fixtureInner)
    if (fakeKind !== fixtureKind) {
      problems.push(
        `${at}.${key}: the fake is ${fakeKind}, the fixture is ${fixtureKind}`,
      )
      continue
    }
    if (fakeKind === "object") {
      problems.push(
        ...subsetProblems(fakeInner, fixtureInner, `${at}.${key}`, discriminant),
      )
    }
    if (fakeKind === "array") {
      problems.push(
        ...arrayProblems(fakeInner, fixtureInner, `${at}.${key}`, discriminant),
      )
    }
  }
  return problems
}

const expectSubset = (
  fake: unknown,
  fixtureValue: unknown,
  at: string,
  discriminant?: string,
): void => {
  expect(subsetProblems(fake, fixtureValue, at, discriminant)).toEqual([])
}

const expectSubsetArray = (
  fake: unknown[],
  fixtureValue: unknown[],
  at: string,
  discriminant?: string,
): void => {
  expect(arrayProblems(fake, fixtureValue, at, discriminant)).toEqual([])
}

type RuleObservation = {
  rule: string
  result: "ok" | "error"
  code: string | null
  balance: number
  totalBalance: number
  events: number
  transactionStatus: string | null
  declinedReason: string | null
}

const runAuthorization = async (
  rule: string,
  amountCents: number,
  descriptor: string,
  useUnknownCard = false,
): Promise<RuleObservation> => {
  const { fake, customer, card } = await setupFunded(5000)
  const cardId = useUnknownCard ? idFor("Card", 9) : card.id
  const result = await fake.simulateAuthorization(cardId, {
    amountCents,
    descriptor,
    mcc: "5814",
  })
  const events = fake.takeEvents().length
  const usd = await readUsd(fake, customer.id)
  const page = expectOk(await fake.listCardTransactions({ cardId: card.id, limit: 10 }))
  const newest = page.data[0]
  return {
    rule,
    result: result instanceof GridError ? "error" : "ok",
    code: errorCode(result),
    balance: usd.balance.amount,
    totalBalance: usd.totalBalance.amount,
    events,
    transactionStatus: newest === undefined ? null : newest.status,
    declinedReason: newest?.cardDeclinedReason ?? null,
  }
}

describe("fake grid", () => {
  it("every key the fake returns is in the fixture with the same type", async () => {
    const fake = createFakeGrid({ now })
    const customer = expectOk(await fake.createCustomer(request, "customer-key"))
    const accounts = expectOk(
      await fake.listInternalAccounts({ customerId: customer.id }),
    )
    const usd = usdAccountOf(accounts)
    const card = expectOk(
      await fake.createCard(
        { customerId: customer.id, fundingSource: usd.id },
        "card-key",
      ),
    )
    const fund = expectOk(await fake.fundInternalAccount(usd.id, 5000, "fund-key"))
    const authorized = expectOk(
      await fake.simulateAuthorization(card.id, {
        amountCents: 1000,
        descriptor: "Blue Mountain Coffee",
        mcc: "5814",
      }),
    )
    expectOk(
      await fake.simulateAuthorization(card.id, {
        amountCents: 1000,
        descriptor: "Blue Mountain Coffee002",
        mcc: "5814",
      }),
    )
    const frozen = expectOk(
      await fake.updateCardStatus(card.id, {
        status: "FROZEN",
        substatus: "END_USER_REQUEST",
        reason: "Cardholder request",
      }),
    )
    const transactionPage = expectOk(
      await fake.listCardTransactions({ cardId: card.id, limit: 10 }),
    )
    const agreements = expectOk(await fake.getAgreements())

    expect(transactionPage.data.map((row) => row.status).sort()).toEqual([
      "AUTHORIZED",
      "DECLINED",
    ])
    expect(transactionPage.hasMore).toBe(false)

    expectSubset(customer, fixtureRecord("customer.json"), "customer", "type")

    const fixtureAccounts = fixtureRows("internal-accounts.json", "data")
    for (const account of accounts.data) {
      const fixtureRow = fixtureAccounts.find(
        (row) => rowValue(row, "balance.currency.code") === account.balance.currency.code,
      )
      expect(fixtureRow).toBeDefined()
      expectSubset(
        account,
        fixtureRow,
        `account.${account.balance.currency.code}`,
        "balance.currency.code",
      )
    }

    expectSubset(card, fixtureRecord("card.json"), "card")
    expectSubset(frozen, fixtureRecord("card-frozen.json"), "frozen card")
    expectSubset(fund, fixtureRecord("fund.json"), "fund")
    expectSubset(authorized, fixtureRecord("simulate.json"), "simulate")
    expectSubset(
      transactionPage,
      fixtureRecord("transactions.json"),
      "transactions",
      "status",
    )

    const fixtureTransactions = fixtureRows("transactions.json", "data")
    for (const row of transactionPage.data) {
      const fixtureRow = fixtureTransactions.find(
        (candidate) => candidate.status === row.status,
      )
      expect(fixtureRow).toBeDefined()
      expectSubset(row, fixtureRow, `transaction.${row.status}`, "status")
    }

    const fixtureAgreements = fixtureRows("agreements.json", "data")
    expectSubsetArray(agreements, fixtureAgreements, "agreements", "type")
  })

  it("reads change nothing and emit nothing", async () => {
    const { fake, customer, card } = await setupFunded(5000)
    expectOk(
      await fake.simulateAuthorization(card.id, {
        amountCents: 1000,
        descriptor: "Blue Mountain Coffee",
        mcc: "5814",
      }),
    )
    fake.takeEvents()

    const snapshot = async (): Promise<string> => {
      const customerRead = await fake.getCustomer(customer.id)
      const accountsRead = await fake.listInternalAccounts({
        customerId: customer.id,
      })
      const cardRead = await fake.getCard(card.id)
      const transactionsRead = await fake.listCardTransactions({
        cardId: card.id,
        limit: 10,
      })
      const agreementsRead = await fake.getAgreements()
      return JSON.stringify([
        customerRead,
        accountsRead,
        cardRead,
        transactionsRead,
        agreementsRead,
      ])
    }

    const before = await snapshot()
    await fake.getAgreements()
    await fake.getAgreements()
    await fake.getCustomer(customer.id)
    await fake.getCustomer(customer.id)
    await fake.listInternalAccounts({ customerId: customer.id })
    await fake.listInternalAccounts({ customerId: customer.id })
    await fake.getCard(card.id)
    await fake.getCard(card.id)
    await fake.listCardTransactions({ cardId: card.id, limit: 10 })
    await fake.listCardTransactions({ cardId: card.id, limit: 10 })
    const after = await snapshot()

    expect(after).toBe(before)
    expect(fake.takeEvents()).toEqual([])
  })

  it("each state change adds exactly one event", async () => {
    const fake = createFakeGrid({ now })
    const customer = expectOk(await fake.createCustomer(request, "customer-key"))
    expect(fake.takeEvents()).toHaveLength(0)
    const accounts = expectOk(
      await fake.listInternalAccounts({ customerId: customer.id }),
    )
    const usd = usdAccountOf(accounts)
    const card = expectOk(
      await fake.createCard(
        { customerId: customer.id, fundingSource: usd.id },
        "card-key",
      ),
    )
    expect(fake.takeEvents()).toHaveLength(0)
    expectOk(await fake.fundInternalAccount(usd.id, 5000, "fund-key"))
    expect(fake.takeEvents()).toHaveLength(0)
    expectOk(
      await fake.updateCardStatus(card.id, {
        status: "FROZEN",
        substatus: "END_USER_REQUEST",
        reason: "Cardholder request",
      }),
    )
    expect(fake.takeEvents()).toHaveLength(1)
    const refused = await fake.updateCardStatus(card.id, {
      status: "FROZEN",
      substatus: "END_USER_REQUEST",
      reason: "Cardholder request",
    })
    expect(errorCode(refused)).toBe("INVALID_STATE_TRANSITION")
    expect(fake.takeEvents()).toHaveLength(0)
    expectOk(
      await fake.simulateAuthorization(card.id, {
        amountCents: 1000,
        descriptor: "Blue Mountain Coffee",
        mcc: "5814",
      }),
    )
    expect(fake.takeEvents()).toHaveLength(1)

    const processing = await setupCard("PROCESSING")
    processing.fake.takeEvents()
    expectOk(await processing.fake.activateCard(processing.card.id))
    expect(processing.fake.takeEvents()).toHaveLength(1)
  })

  it("updatedAt strictly increases on every change", async () => {
    const fake = createFakeGrid({ now })
    const customer = expectOk(await fake.createCustomer(request, "customer-key"))
    const accounts = expectOk(
      await fake.listInternalAccounts({ customerId: customer.id }),
    )
    const account = usdAccountOf(accounts)
    const funded = expectOk(await fake.fundInternalAccount(account.id, 5000, "fund-key"))
    const card = expectOk(
      await fake.createCard(
        { customerId: customer.id, fundingSource: account.id },
        "card-key",
      ),
    )
    expectOk(
      await fake.simulateAuthorization(card.id, {
        amountCents: 1000,
        descriptor: "Blue Mountain Coffee",
        mcc: "5814",
      }),
    )
    const accountAfter = await readUsd(fake, customer.id)
    const frozen = expectOk(
      await fake.updateCardStatus(card.id, {
        status: "FROZEN",
        substatus: "END_USER_REQUEST",
        reason: "Cardholder request",
      }),
    )
    const unfrozen = expectOk(
      await fake.updateCardStatus(card.id, {
        status: "ACTIVE",
        substatus: "END_USER_REQUEST",
        reason: "Cardholder request",
      }),
    )
    const closed = expectOk(
      await fake.updateCardStatus(card.id, {
        status: "CLOSED",
        substatus: "END_USER_REQUEST",
        reason: "Cardholder request",
      }),
    )

    expect(Date.parse(funded.updatedAt)).toBeGreaterThan(Date.parse(account.updatedAt))
    expect(Date.parse(accountAfter.updatedAt)).toBeGreaterThan(
      Date.parse(funded.updatedAt),
    )
    expect(accountAfter.createdAt).toBe(account.createdAt)
    expect(Date.parse(frozen.updatedAt)).toBeGreaterThan(Date.parse(card.updatedAt))
    expect(Date.parse(unfrozen.updatedAt)).toBeGreaterThan(Date.parse(frozen.updatedAt))
    expect(Date.parse(closed.updatedAt)).toBeGreaterThan(Date.parse(unfrozen.updatedAt))
    expect(frozen.createdAt).toBe(card.createdAt)
    expect(unfrozen.createdAt).toBe(card.createdAt)
    expect(closed.createdAt).toBe(card.createdAt)
  })

  it("a customer without an email or with an example.com email is refused", async () => {
    const fake = createFakeGrid({ now })
    const missing = await fake.createCustomer(withoutEmail(), "missing")
    expect(missing).toBeInstanceOf(GridApiError)
    expect(errorCode(missing)).toBe("INVALID_INPUT")
    const example = await fake.createCustomer(
      { ...request, email: "someone@example.com" },
      "example",
    )
    expect(example).toBeInstanceOf(GridApiError)
    expect(errorCode(example)).toBe("INVALID_INPUT")
    expect(fake.takeEvents()).toHaveLength(0)
    expect(await fake.getCustomer(idFor("Customer", 1))).toBeInstanceOf(GridApiError)
  })

  it("a customer whose consents lack the end-user terms is refused", async () => {
    const fake = createFakeGrid({ now })
    const bodies: GridCreateCustomerRequest[] = [
      { ...request, agreementConsents: [] },
      {
        ...request,
        agreementConsents: request.agreementConsents.filter(
          (consent) => consent.type !== "LIGHTSPARK_END_USER_TERMS",
        ),
      },
    ]
    const codes: (string | null)[] = []
    for (const [index, body] of bodies.entries()) {
      codes.push(errorCode(await fake.createCustomer(body, `refused-${index}`)))
    }
    expect(codes).toEqual(["INVALID_INPUT", "INVALID_INPUT"])
    expect(fake.takeEvents()).toHaveLength(0)
    expect(await fake.getCustomer(idFor("Customer", 1))).toBeInstanceOf(GridApiError)
    const created = expectOk(await fake.createCustomer(request, "valid"))
    expect(created.id).toBe(idFor("Customer", 1))
  })

  it("the same idempotency key returns the same customer, card and funding", async () => {
    const fake = createFakeGrid({ now })
    const first = expectOk(await fake.createCustomer(request, "customer-key"))
    const second = expectOk(await fake.createCustomer(request, "customer-key"))
    expect(second.id).toBe(first.id)
    const accounts = expectOk(await fake.listInternalAccounts({ customerId: first.id }))
    expect(accounts.data).toHaveLength(4)
    const usd = usdAccountOf(accounts)
    const card = expectOk(
      await fake.createCard({ customerId: first.id, fundingSource: usd.id }, "card-key"),
    )
    const sameCard = expectOk(
      await fake.createCard({ customerId: first.id, fundingSource: usd.id }, "card-key"),
    )
    expect(sameCard.id).toBe(card.id)
    const otherCard = expectOk(
      await fake.createCard(
        { customerId: first.id, fundingSource: usd.id },
        "other-card-key",
      ),
    )
    expect(otherCard.id).toBe(idFor("Card", 2))
    const firstFund = expectOk(await fake.fundInternalAccount(usd.id, 5000, "fund-key"))
    const secondFund = expectOk(await fake.fundInternalAccount(usd.id, 5000, "fund-key"))
    expect(secondFund.id).toBe(firstFund.id)
    expect(firstFund.balance.amount).toBe(5000)
    const after = await readUsd(fake, first.id)
    expect(after.balance.amount).toBe(5000)
  })

  it("a customer gets four internal accounts and one of them is USD INTERNAL_FIAT", async () => {
    const fake = createFakeGrid({ now })
    const customer = expectOk(await fake.createCustomer(request, "customer-key"))
    const page = expectOk(await fake.listInternalAccounts({ customerId: customer.id }))
    expect(page.hasMore).toBe(false)
    expect(page.totalCount).toBe(4)
    expect(page.data.map((account) => account.balance.currency.code)).toEqual([
      "USDT",
      "USDC",
      "USD",
      "USDL",
    ])
    const usd = page.data.find((account) => account.balance.currency.code === "USD")
    expect(usd?.type).toBe("INTERNAL_FIAT")
    expect(usd?.cardCapabilities).toBeDefined()
    const usdt = page.data.find((account) => account.balance.currency.code === "USDT")
    expect(usdt).toBeDefined()
    expect(Object.prototype.hasOwnProperty.call(usdt, "cardCapabilities")).toBe(false)
  })

  it("a card is ACTIVE in the create response by default", async () => {
    const { fake, card } = await setupCard("ACTIVE")
    expect(card.status).toBe("ACTIVE")
    const read = expectOk(await fake.getCard(card.id))
    expect(read.status).toBe("ACTIVE")
  })

  it("a PROCESSING card turns ACTIVE only on activateCard", async () => {
    const { fake, card } = await setupCard("PROCESSING")
    expect(card.status).toBe("PROCESSING")
    const refused = await fake.updateCardStatus(card.id, {
      status: "ACTIVE",
      substatus: "END_USER_REQUEST",
      reason: "Cardholder request",
    })
    expect(errorCode(refused)).toBe("INVALID_STATE_TRANSITION")
    expect(expectOk(await fake.getCard(card.id)).status).toBe("PROCESSING")
    const activated = expectOk(await fake.activateCard(card.id))
    expect(activated.status).toBe("ACTIVE")
    expect(expectOk(await fake.getCard(card.id)).status).toBe("ACTIVE")
  })

  it("a timeout after commit returns the stored card on retry with the same key", async () => {
    const { fake, customer, usdId } = await setupCard("ACTIVE")
    fake.failNextCreateCardAfterCommit()
    const timedOut = await fake.createCard(
      { customerId: customer.id, fundingSource: usdId },
      "retry-key",
    )
    expect(timedOut).toBeInstanceOf(GridTimeoutError)
    const retried = expectOk(
      await fake.createCard(
        { customerId: customer.id, fundingSource: usdId },
        "retry-key",
      ),
    )
    // setupCard already made Card 1, so the timed-out create stored Card 2.
    expect(retried.id).toBe(idFor("Card", 2))
    const read = expectOk(await fake.getCard(retried.id))
    expect(read.id).toBe(retried.id)
    // The retry used no counter: the next new key gets Card 3.
    const other = expectOk(
      await fake.createCard(
        { customerId: customer.id, fundingSource: usdId },
        "other-key",
      ),
    )
    expect(other.id).toBe(idFor("Card", 3))
  })

  it("freeze, unfreeze and close follow the transition table", async () => {
    const targets: ("ACTIVE" | "FROZEN" | "CLOSED")[] = ["ACTIVE", "FROZEN", "CLOSED"]
    const fromStatuses: GridCardStatus[] = [
      "ACTIVE",
      "FROZEN",
      "CLOSED",
      "PROCESSING",
      "PENDING_KYC",
      "PENDING_AUTH",
    ]
    const expected: Record<string, Record<string, string | null>> = {
      ACTIVE: { ACTIVE: "INVALID_STATE_TRANSITION", FROZEN: null, CLOSED: null },
      FROZEN: { ACTIVE: null, FROZEN: "INVALID_STATE_TRANSITION", CLOSED: null },
      CLOSED: {
        ACTIVE: "CARD_ALREADY_CLOSED",
        FROZEN: "CARD_ALREADY_CLOSED",
        CLOSED: "CARD_ALREADY_CLOSED",
      },
      PROCESSING: {
        ACTIVE: "INVALID_STATE_TRANSITION",
        FROZEN: "INVALID_STATE_TRANSITION",
        CLOSED: "INVALID_STATE_TRANSITION",
      },
      PENDING_KYC: {
        ACTIVE: "INVALID_STATE_TRANSITION",
        FROZEN: "INVALID_STATE_TRANSITION",
        CLOSED: "INVALID_STATE_TRANSITION",
      },
      PENDING_AUTH: {
        ACTIVE: "INVALID_STATE_TRANSITION",
        FROZEN: "INVALID_STATE_TRANSITION",
        CLOSED: "INVALID_STATE_TRANSITION",
      },
    }
    type Observation = {
      from: GridCardStatus
      to: string
      code: string | null
      status: GridCardStatus
      updated: boolean
    }
    const observations: Observation[] = []
    for (const from of fromStatuses) {
      for (const to of targets) {
        const setup = await setupCard(from)
        const result = await setup.fake.updateCardStatus(setup.card.id, {
          status: to,
          substatus: "END_USER_REQUEST",
          reason: "Cardholder request",
        })
        const after = expectOk(await setup.fake.getCard(setup.card.id))
        observations.push({
          from,
          to,
          code: errorCode(result),
          status: after.status,
          updated: Date.parse(after.updatedAt) > Date.parse(setup.card.updatedAt),
        })
      }
    }
    const expectedObservations = fromStatuses.flatMap((from) =>
      targets.map((to) => {
        const code = expected[from][to]
        return {
          from,
          to,
          code,
          status: code === null ? to : from,
          updated: code === null,
        }
      }),
    )
    expect(observations).toEqual(expectedObservations)
  })

  it("funding adds to the balance", async () => {
    const { fake, customer, usdId } = await setupFunded(0)
    const first = expectOk(await fake.fundInternalAccount(usdId, 5000, "fund-key-1"))
    expect(first.balance.amount).toBe(5000)
    expect(first.totalBalance.amount).toBe(5000)
    const second = expectOk(await fake.fundInternalAccount(usdId, 2500, "fund-key-2"))
    expect(second.balance.amount).toBe(7500)
    expect(second.totalBalance.amount).toBe(7500)
    const read = await readUsd(fake, customer.id)
    expect(read.balance.amount).toBe(7500)
    expect(read.totalBalance.amount).toBe(7500)
  })

  it("funding out of range is refused", async () => {
    const { fake, customer, usdId } = await setupFunded(0)
    const accounts = expectOk(
      await fake.listInternalAccounts({ customerId: customer.id }),
    )
    const usdt = accounts.data.find((account) => account.balance.currency.code === "USDT")
    if (usdt === undefined) throw new Error("no USDT account")
    const codes = [
      errorCode(await fake.fundInternalAccount(usdId, 0, "zero")),
      errorCode(await fake.fundInternalAccount(usdId, 100001, "high")),
      errorCode(await fake.fundInternalAccount(usdt.id, 5000, "wrong-type")),
    ]
    expect(codes).toEqual(["INVALID_INPUT", "INVALID_INPUT", "INVALID_INPUT"])
    const read = await readUsd(fake, customer.id)
    expect(read.balance.amount).toBe(0)
    expect(read.totalBalance.amount).toBe(0)
    expect(fake.takeEvents()).toHaveLength(0)
  })

  it("the authorization rules apply in order", async () => {
    const long002 = `${"x".repeat(23)}002`
    const observations = [
      await runAuthorization("rule 1 unknown card", 1000, long002, true),
      await runAuthorization("rule 2 descriptor too long", 1000, long002),
      await runAuthorization("rule 3 002", 1000, "Coffee002"),
      await runAuthorization("rule 4 003", 1000, "Coffee003"),
      await runAuthorization("rule 5 authorized", 1000, "Coffee"),
      await runAuthorization("rule 6 insufficient", 5001, "Coffee"),
      await runAuthorization("rule 3 002 on a funded card", 1000, "Extra002"),
      await runAuthorization("rule 4 003 on an ACTIVE funded card", 1000, "Extra003"),
    ]
    const expected: RuleObservation[] = [
      {
        rule: "rule 1 unknown card",
        result: "error",
        code: "NOT_FOUND",
        balance: 5000,
        totalBalance: 5000,
        events: 0,
        transactionStatus: null,
        declinedReason: null,
      },
      {
        rule: "rule 2 descriptor too long",
        result: "error",
        code: "INVALID_INPUT",
        balance: 5000,
        totalBalance: 5000,
        events: 0,
        transactionStatus: null,
        declinedReason: null,
      },
      {
        rule: "rule 3 002",
        result: "ok",
        code: null,
        balance: 5000,
        totalBalance: 5000,
        events: 1,
        transactionStatus: "DECLINED",
        declinedReason: "INSUFFICIENT_FUNDS",
      },
      {
        rule: "rule 4 003",
        result: "ok",
        code: null,
        balance: 5000,
        totalBalance: 5000,
        events: 1,
        transactionStatus: "DECLINED",
        declinedReason: "CARD_NOT_ACTIVE",
      },
      {
        rule: "rule 5 authorized",
        result: "ok",
        code: null,
        balance: 4000,
        totalBalance: 5000,
        events: 1,
        transactionStatus: "AUTHORIZED",
        declinedReason: null,
      },
      {
        rule: "rule 6 insufficient",
        result: "ok",
        code: null,
        balance: 5000,
        totalBalance: 5000,
        events: 1,
        transactionStatus: "DECLINED",
        declinedReason: "INSUFFICIENT_FUNDS",
      },
      {
        rule: "rule 3 002 on a funded card",
        result: "ok",
        code: null,
        balance: 5000,
        totalBalance: 5000,
        events: 1,
        transactionStatus: "DECLINED",
        declinedReason: "INSUFFICIENT_FUNDS",
      },
      {
        rule: "rule 4 003 on an ACTIVE funded card",
        result: "ok",
        code: null,
        balance: 5000,
        totalBalance: 5000,
        events: 1,
        transactionStatus: "DECLINED",
        declinedReason: "CARD_NOT_ACTIVE",
      },
    ]
    expect(observations).toEqual(expected)
  })

  it("a frozen card with a plain descriptor is approved", async () => {
    const { fake, customer, card } = await setupFunded(5000, "FROZEN")
    const result = expectOk(
      await fake.simulateAuthorization(card.id, {
        amountCents: 1000,
        descriptor: "Blue Mountain Coffee",
        mcc: "5814",
      }),
    )
    expect(typeof result.issuerTransactionToken).toBe("string")
    const usd = await readUsd(fake, customer.id)
    expect(usd.balance.amount).toBe(4000)
    expect(usd.totalBalance.amount).toBe(5000)
    expect(fake.takeEvents()).toHaveLength(1)
  })

  it("a frozen card with the 003 suffix is declined CARD_NOT_ACTIVE and the balance is unchanged", async () => {
    const { fake, customer, card } = await setupFunded(5000, "FROZEN")
    expectOk(
      await fake.simulateAuthorization(card.id, {
        amountCents: 1000,
        descriptor: "Blue Mountain Coffee003",
        mcc: "5814",
      }),
    )
    const usd = await readUsd(fake, customer.id)
    expect(usd.balance.amount).toBe(5000)
    expect(usd.totalBalance.amount).toBe(5000)
    const page = expectOk(await fake.listCardTransactions({ cardId: card.id, limit: 10 }))
    expect(page.data[0]?.status).toBe("DECLINED")
    expect(page.data[0]?.cardDeclinedReason).toBe("CARD_NOT_ACTIVE")
  })

  it("the transaction keeps the descriptor as sent", async () => {
    const { fake, card } = await setupFunded(5000)
    const descriptor = "Blue Mountain Coffee"
    expectOk(
      await fake.simulateAuthorization(card.id, {
        amountCents: 1000,
        descriptor,
        mcc: "5814",
      }),
    )
    const page = expectOk(await fake.listCardTransactions({ cardId: card.id, limit: 10 }))
    const row = page.data[0]
    expect(row?.description).toBe(descriptor)
    expect(row?.merchant.descriptor).toBe(descriptor)
  })

  it("transactions page newest first with a cursor", async () => {
    const { fake, card } = await setupFunded(5000)
    const descriptors = ["Coffee A", "Coffee B", "Coffee C"]
    for (const descriptor of descriptors) {
      expectOk(
        await fake.simulateAuthorization(card.id, {
          amountCents: 100,
          descriptor,
          mcc: "5814",
        }),
      )
    }
    const first = expectOk(await fake.listCardTransactions({ cardId: card.id, limit: 2 }))
    expect(first.data.map((row) => row.description)).toEqual(["Coffee C", "Coffee B"])
    expect(first.hasMore).toBe(true)
    expect(typeof first.nextCursor).toBe("string")
    expect(first.totalCount).toBe(3)
    const cursor = first.nextCursor
    expect(cursor).toBeDefined()
    const second = expectOk(
      await fake.listCardTransactions({
        cardId: card.id,
        limit: 2,
        cursor,
      }),
    )
    expect(second.data.map((row) => row.description)).toEqual(["Coffee A"])
    expect(second.hasMore).toBe(false)
    expect("nextCursor" in second).toBe(false)
    expect(second.totalCount).toBe(3)
  })
})
