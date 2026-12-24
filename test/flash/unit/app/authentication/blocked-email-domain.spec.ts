const mockFindByUserId = jest.fn()
const mockHasEmail = jest.fn()
const mockAddEmail = jest.fn()
const mockSendCode = jest.fn()
const mockStrike = jest.fn()

jest.mock("@config", () => ({
  getBlockedEmailDomains: () => ["guerrillamailblock.com", "guerillamailblock.com"],
}))
jest.mock("@app/accounts/record-abuse-strike", () => ({
  AbuseStrikeReasons: { blockedEmailDomain: "blocked-email-domain" },
  recordAbuseStrike: (...args: unknown[]) => mockStrike(...args),
}))
jest.mock("@app/notifications/send-security-notification", () => ({
  notifySecurityEvent: jest.fn(),
  SecurityNotificationKind: {},
}))
jest.mock("@domain/users", () => ({
  isEmailAtDomain: jest.requireActual("@domain/users/email-domain").isEmailAtDomain,
}))
jest.mock("@services/alerts/ops-events", () => ({ notifyOpsEvent: jest.fn() }))
jest.mock("@services/logger", () => ({ baseLogger: { info: jest.fn() } }))
jest.mock("@services/kratos", () => ({
  AuthWithEmailPasswordlessService: () => ({
    hasEmail: mockHasEmail,
    addUnverifiedEmailToIdentity: mockAddEmail,
    sendEmailWithCode: mockSendCode,
  }),
}))
jest.mock("@services/mongoose", () => ({
  AccountsRepository: () => ({ findByUserId: mockFindByUserId }),
  UsersRepository: () => ({ findById: async () => ({ id: "user" }) }),
}))

import { addEmailToIdentity } from "@app/authentication/email"
import { ValidationError } from "@domain/shared"

const userId = "user" as UserId
const add = (email: string) =>
  addEmailToIdentity({ email: email as EmailAddress, userId })

beforeEach(() => {
  jest.clearAllMocks()
  mockFindByUserId.mockResolvedValue({ id: "account" })
  mockHasEmail.mockResolvedValue(false)
  mockAddEmail.mockResolvedValue({})
  mockSendCode.mockResolvedValue("flow")
})

describe("blocked email domains", () => {
  it.each([
    "a@guerrillamailblock.com",
    "a@guerillamailblock.com",
    "A@GuerrillaMailBlock.com",
    "a@mx.guerrillamailblock.com",
  ])("refuses %s and strikes, storing and sending nothing", async (email) => {
    expect(await add(email)).toBeInstanceOf(ValidationError)
    expect(mockStrike).toHaveBeenCalledWith({
      accountId: "account",
      reason: "blocked-email-domain",
    })
    expect(mockAddEmail).not.toHaveBeenCalled()
    expect(mockSendCode).not.toHaveBeenCalled()
  })

  it.each([
    "a@example.com",
    "guerrillamailblock.com@example.com",
    "a@notguerrillamailblock.com",
    "a@guerrillamailblock.com.example.com",
  ])("lets %s through", async (email) => {
    expect(await add(email)).toEqual({ emailRegistrationId: "flow", me: { id: "user" } })
    expect(mockStrike).not.toHaveBeenCalled()
  })
})
