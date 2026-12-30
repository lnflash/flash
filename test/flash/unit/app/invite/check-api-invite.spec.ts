const mockDailyLimit = jest.fn()
const mockSmsBlocked = jest.fn()
const mockWhatsAppBlocked = jest.fn()
jest.mock("@config", () => ({
  getApiInviteDailyLimit: (accountId: unknown) => mockDailyLimit(accountId),
  getSmsAuthBlockedCountries: () => mockSmsBlocked(),
  getWhatsAppAuthBlockedCountries: () => mockWhatsAppBlocked(),
}))

import { checkApiInvite } from "@app/invite/check-api-invite"
import { InviteMethod } from "@domain/invite"
import { ValidationError } from "@domain/shared"

const ACCOUNT_ID = "507f1f77bcf86cd799439011" as AccountId
const JAMAICA = "+18765550100"
const NIGERIA = "+2348031234567"
const UZBEKISTAN = "+998901234567"

const check = (contact: string, method = InviteMethod.LINK) =>
  checkApiInvite({ accountId: ACCOUNT_ID, contact, method })

describe("checkApiInvite", () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockDailyLimit.mockReturnValue(50)
    mockSmsBlocked.mockReturnValue(["UZ", "NG"])
    mockWhatsAppBlocked.mockReturnValue(["UZ"])
  })

  it("allows an approved partner a link and returns its daily limit", () => {
    expect(check(JAMAICA)).toEqual({ dailyLimit: 50 })
    expect(mockDailyLimit).toHaveBeenCalledWith(ACCOUNT_ID)
  })

  it.each([InviteMethod.SMS, InviteMethod.WHATSAPP])(
    "refuses %s: Flash has no sender for it",
    (method) => {
      expect(check(JAMAICA, method)).toBeInstanceOf(ValidationError)
    },
  )

  it("refuses an account that is not approved", () => {
    mockDailyLimit.mockReturnValue(undefined)
    expect(check(JAMAICA, InviteMethod.SMS)).toBeInstanceOf(ValidationError)
  })

  it("refuses email: anyone with the link could accept it", () => {
    expect(check("friend@example.com", InviteMethod.EMAIL)).toBeInstanceOf(
      ValidationError,
    )
  })

  it("refuses a country only if no kind of sign-up code goes there", () => {
    expect(check(UZBEKISTAN)).toBeInstanceOf(ValidationError)
    // no text messages, but WhatsApp
    expect(check(NIGERIA)).toEqual({ dailyLimit: 50 })
  })

  // +1 738 is in service and can sign up, but has no country in the metadata.
  it("takes a number with no country as any country with its calling code", () => {
    const newAreaCode = "+17382345678"
    expect(check(newAreaCode)).toEqual({ dailyLimit: 50 })

    mockSmsBlocked.mockReturnValue(["JM"])
    mockWhatsAppBlocked.mockReturnValue(["JM"])
    expect(check(newAreaCode)).toBeInstanceOf(ValidationError)
  })

  // Sign-up needs one kind of code that every possible country gets.
  it("refuses a number with no country when each kind of code is blocked somewhere", () => {
    mockSmsBlocked.mockReturnValue(["JM"])
    mockWhatsAppBlocked.mockReturnValue(["TT"])
    expect(check("+17382345678")).toBeInstanceOf(ValidationError)
    expect(check(JAMAICA)).toEqual({ dailyLimit: 50 })
  })

  it.each([
    ["with an unassigned calling code", "+99912345678"],
    ["that is too short", "+1876555010"],
  ])("refuses a number %s", (_name, contact) => {
    expect(check(contact)).toBeInstanceOf(ValidationError)
  })

  it("refuses a spelling nobody can sign up with, and says how to write it", () => {
    const result = check("+4407911123456")
    expect(result).toBeInstanceOf(ValidationError)
    expect((result as ValidationError).message).toContain("+447911123456")
    expect(check("+447911123456")).toEqual({ dailyLimit: 50 })
  })
})
