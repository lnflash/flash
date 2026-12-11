import { CouldNotFindError } from "@domain/errors"
import { dispatchGridEvent } from "@services/grid/webhook/dispatch"
import { GridWebhookEnvelope } from "@services/grid/types"

const mockEnv = {
  api: { getCustomer: jest.fn() },
  findCardholderByCustomerId: jest.fn(),
  updateCardholderKyc: jest.fn(),
  applyCardUpdate: jest.fn(),
  sendOutcome: jest.fn(),
  logInfo: jest.fn(),
}

jest.mock("@services/logger", () => {
  const logger = {
    info: (...args: unknown[]) => mockEnv.logInfo(...args),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
    trace: jest.fn(),
    fatal: jest.fn(),
    child: () => logger,
  }
  return { baseLogger: logger }
})

jest.mock("@services/grid", () => ({
  gridApi: () => mockEnv.api,
}))

jest.mock("@services/mongoose/grid-cardholders", () => ({
  findCardholderByCustomerId: (...args: unknown[]) =>
    mockEnv.findCardholderByCustomerId(...args),
  updateCardholderKyc: (...args: unknown[]) => mockEnv.updateCardholderKyc(...args),
}))

jest.mock("@services/mongoose/grid-cards", () => ({
  applyCardUpdate: (...args: unknown[]) => mockEnv.applyCardUpdate(...args),
}))

jest.mock("@app/notifications/send-outcome-notification", () => ({
  sendOutcomeNotificationBestEffort: (...args: unknown[]) => mockEnv.sendOutcome(...args),
}))

const NOW = "2026-12-11T12:00:00.000Z"

const envelope = (type: string, data: unknown): GridWebhookEnvelope => ({
  id: "Webhook:00000000-0000-0000-0000-000000000001",
  type,
  timestamp: NOW,
  data,
})

const cardData = (overrides: Record<string, unknown> = {}) => ({
  id: "Card:00000000-0000-0000-0000-000000000001",
  customerId: "Customer:00000000-0000-0000-0000-000000000001",
  status: "ACTIVE",
  brand: "VISA",
  form: "VIRTUAL",
  currency: "USD",
  last4: "1111",
  expMonth: 12,
  expYear: 2030,
  fundingSource: "InternalAccount:1",
  pinStatus: "NOT_SET",
  cardCapabilities: {},
  maxNetworkRiskScore: null,
  createdAt: NOW,
  updatedAt: NOW,
  ...overrides,
})

const transactionData = (overrides: Record<string, unknown> = {}) => ({
  id: "Transaction:00000000-0000-0000-0000-000000000001",
  cardId: "Card:00000000-0000-0000-0000-000000000001",
  customerId: "Customer:00000000-0000-0000-0000-000000000001",
  platformCustomerId: "acct-1",
  accountId: "InternalAccount:1",
  type: "CARD",
  status: "AUTHORIZED",
  direction: "DEBIT",
  merchant: { descriptor: "Blue Mountain Coffee", mcc: "5814", country: "US" },
  description: "Blue Mountain Coffee",
  authorizedAmount: { amount: 450, currency: { code: "USD", decimals: 2 } },
  fees: [],
  issuerTransactionToken: "token-1",
  authorizedAt: NOW,
  createdAt: NOW,
  updatedAt: NOW,
  ...overrides,
})

beforeEach(() => {
  jest.clearAllMocks()
  mockEnv.api.getCustomer.mockResolvedValue({
    id: "Customer:00000000-0000-0000-0000-000000000001",
    kycStatus: "APPROVED",
  })
  mockEnv.findCardholderByCustomerId.mockResolvedValue(
    new CouldNotFindError("Cardholder not found"),
  )
  mockEnv.updateCardholderKyc.mockResolvedValue({})
  mockEnv.applyCardUpdate.mockResolvedValue(true)
  mockEnv.sendOutcome.mockResolvedValue(undefined)
})

const holdCustomer = () =>
  mockEnv.findCardholderByCustomerId.mockResolvedValue({
    accountId: "acct-1",
    customerId: "Customer:00000000-0000-0000-0000-000000000001",
    kycStatus: "PENDING",
  })

describe("dispatchGridEvent", () => {
  it("kyc events store the status read from Grid", async () => {
    holdCustomer()
    const result = await dispatchGridEvent(
      envelope("CUSTOMER.KYC_STATUS_CHANGED", {
        id: "Customer:00000000-0000-0000-0000-000000000001",
        kycStatus: "PENDING",
      }),
    )

    expect(result).toBe(true)
    expect(mockEnv.api.getCustomer).toHaveBeenCalledWith(
      "Customer:00000000-0000-0000-0000-000000000001",
    )
    expect(mockEnv.updateCardholderKyc).toHaveBeenCalledWith(
      "Customer:00000000-0000-0000-0000-000000000001",
      "APPROVED",
    )
  })

  it("a late PENDING event cannot undo APPROVED", async () => {
    holdCustomer()
    await dispatchGridEvent(
      envelope("CUSTOMER.KYC_STATUS_CHANGED", {
        id: "Customer:00000000-0000-0000-0000-000000000001",
        kycStatus: "PENDING",
      }),
    )

    expect(mockEnv.updateCardholderKyc).toHaveBeenCalledWith(
      "Customer:00000000-0000-0000-0000-000000000001",
      "APPROVED",
    )
    expect(mockEnv.updateCardholderKyc).not.toHaveBeenCalledWith(
      "Customer:00000000-0000-0000-0000-000000000001",
      "PENDING",
    )
  })

  it("a failed customer read returns an error", async () => {
    holdCustomer()
    const failure = new Error("customer read failed")
    mockEnv.api.getCustomer.mockResolvedValue(failure)

    const result = await dispatchGridEvent(
      envelope("CUSTOMER.KYC_STATUS_CHANGED", {
        id: "Customer:00000000-0000-0000-0000-000000000001",
      }),
    )

    expect(result).toBe(failure)
    expect(mockEnv.updateCardholderKyc).not.toHaveBeenCalled()
  })

  it("a kyc event for a customer we do not hold is acknowledged with type and id only", async () => {
    const result = await dispatchGridEvent(
      envelope("CUSTOMER.KYC_STATUS_CHANGED", {
        id: "Customer:00000000-0000-0000-0000-000000000009",
        kycStatus: "APPROVED",
        legalName: "Ada Q Cardholder",
      }),
    )

    expect(result).toBe(true)
    expect(mockEnv.api.getCustomer).not.toHaveBeenCalled()
    expect(mockEnv.updateCardholderKyc).not.toHaveBeenCalled()
    expect(mockEnv.logInfo).toHaveBeenCalledTimes(1)
    expect(mockEnv.logInfo.mock.calls[0][0]).toEqual({
      eventType: "CUSTOMER.KYC_STATUS_CHANGED",
      eventId: "Webhook:00000000-0000-0000-0000-000000000001",
    })
  })

  it("a cardholder gone before the kyc write is still acknowledged", async () => {
    holdCustomer()
    mockEnv.updateCardholderKyc.mockResolvedValue(new CouldNotFindError("gone"))

    const result = await dispatchGridEvent(
      envelope("CUSTOMER.KYC_STATUS_CHANGED", {
        id: "Customer:00000000-0000-0000-0000-000000000001",
      }),
    )

    expect(result).toBe(true)
    expect(mockEnv.logInfo.mock.calls[0][0]).toEqual({
      eventType: "CUSTOMER.KYC_STATUS_CHANGED",
      eventId: "Webhook:00000000-0000-0000-0000-000000000001",
    })
  })

  it("a cardholder read failure on a kyc event returns an error", async () => {
    const failure = new Error("database down")
    mockEnv.findCardholderByCustomerId.mockResolvedValue(failure)

    const result = await dispatchGridEvent(
      envelope("CUSTOMER.KYC_STATUS_CHANGED", {
        id: "Customer:00000000-0000-0000-0000-000000000001",
      }),
    )

    expect(result).toBe(failure)
    expect(mockEnv.api.getCustomer).not.toHaveBeenCalled()
  })

  it("a newer card status is applied", async () => {
    const card = cardData({ status: "FROZEN" })

    const result = await dispatchGridEvent(envelope("CARD.STATUS_CHANGE", card))

    expect(result).toBe(true)
    expect(mockEnv.applyCardUpdate).toHaveBeenCalledWith(
      "Card:00000000-0000-0000-0000-000000000001",
      card,
    )
  })

  it("a status event for an unknown card is accepted", async () => {
    mockEnv.applyCardUpdate.mockResolvedValue(false)

    const result = await dispatchGridEvent(
      envelope("CARD.STATUS_CHANGE", cardData({ status: "FROZEN" })),
    )

    expect(result).toBe(true)
    expect(mockEnv.applyCardUpdate).toHaveBeenCalledTimes(1)
  })

  it("an authorized purchase sends one push with amount and merchant", async () => {
    mockEnv.findCardholderByCustomerId.mockResolvedValue({ accountId: "acct-1" })

    const result = await dispatchGridEvent(
      envelope("CARD_TRANSACTION.AUTHORIZED", transactionData()),
    )

    expect(result).toBe(true)
    expect(mockEnv.sendOutcome).toHaveBeenCalledTimes(1)
    expect(mockEnv.sendOutcome.mock.calls[0][0]).toMatchObject({
      accountId: "acct-1",
      phraseBase: "notification.virtualCard.purchase",
      dataType: "virtual_card",
      amountArg: "$4.50",
      extraData: { merchant: "Blue Mountain Coffee" },
    })
  })

  it("a declined purchase sends the declined push", async () => {
    mockEnv.findCardholderByCustomerId.mockResolvedValue({ accountId: "acct-1" })

    const result = await dispatchGridEvent(
      envelope("CARD_TRANSACTION.DECLINED", transactionData({ status: "DECLINED" })),
    )

    expect(result).toBe(true)
    expect(mockEnv.sendOutcome.mock.calls[0][0]).toMatchObject({
      phraseBase: "notification.virtualCard.declined",
      amountArg: "$4.50",
      extraData: { merchant: "Blue Mountain Coffee" },
    })
  })

  it("a test suffix is cut from the merchant", async () => {
    mockEnv.findCardholderByCustomerId.mockResolvedValue({ accountId: "acct-1" })

    await dispatchGridEvent(
      envelope(
        "CARD_TRANSACTION.AUTHORIZED",
        transactionData({
          merchant: {
            descriptor: "Blue Mountain Coffee003",
            mcc: "5814",
            country: "US",
          },
        }),
      ),
    )

    expect(mockEnv.sendOutcome.mock.calls[0][0]).toMatchObject({
      extraData: { merchant: "Blue Mountain Coffee" },
    })
  })

  it("an event for an unknown customer is accepted and sends nothing", async () => {
    const result = await dispatchGridEvent(
      envelope("CARD_TRANSACTION.AUTHORIZED", transactionData()),
    )

    expect(result).toBe(true)
    expect(mockEnv.sendOutcome).not.toHaveBeenCalled()
  })

  it("a push failure still returns true", async () => {
    mockEnv.findCardholderByCustomerId.mockResolvedValue({ accountId: "acct-1" })
    mockEnv.sendOutcome.mockRejectedValue(new Error("push failed"))

    const result = await dispatchGridEvent(
      envelope("CARD_TRANSACTION.AUTHORIZED", transactionData()),
    )

    expect(result).toBe(true)
    expect(mockEnv.sendOutcome).toHaveBeenCalledTimes(1)
  })

  it("a repository failure returns an error", async () => {
    const failure = new Error("database down")
    mockEnv.findCardholderByCustomerId.mockResolvedValue(failure)

    const result = await dispatchGridEvent(
      envelope("CARD_TRANSACTION.AUTHORIZED", transactionData()),
    )

    expect(result).toBe(failure)
    expect(mockEnv.sendOutcome).not.toHaveBeenCalled()
  })

  it("unknown types are accepted", async () => {
    for (const type of ["TEST", "CARD.CREATED", "CUSTOMER.UPDATED"]) {
      expect(await dispatchGridEvent(envelope(type, { id: "x" }))).toBe(true)
    }

    expect(mockEnv.api.getCustomer).not.toHaveBeenCalled()
    expect(mockEnv.applyCardUpdate).not.toHaveBeenCalled()
    expect(mockEnv.findCardholderByCustomerId).not.toHaveBeenCalled()
    expect(mockEnv.sendOutcome).not.toHaveBeenCalled()
  })
})
