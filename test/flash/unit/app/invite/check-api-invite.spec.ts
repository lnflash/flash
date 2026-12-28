const mockDailyLimit = jest.fn()
const mockSmsBlocked = jest.fn()
jest.mock("@config", () => ({
  getApiInviteDailyLimit: (accountId: unknown) => mockDailyLimit(accountId),
  getSmsAuthBlockedCountries: () => mockSmsBlocked(),
  getWhatsAppAuthBlockedCountries: () => ["UZ"],
}))

import { checkApiInvite } from "@app/invite/check-api-invite"
import { InviteMethod } from "@domain/invite"
import { ValidationError } from "@domain/shared"

const ACCOUNT_ID = "507f1f77bcf86cd799439011" as AccountId
const JAMAICA = "+18765550100"
const NIGERIA = "+2348031234567"
const UZBEKISTAN = "+998901234567"

const check = (contact: string, method: InviteMethod) =>
  checkApiInvite({ accountId: ACCOUNT_ID, contact, method })

describe("checkApiInvite", () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockDailyLimit.mockReturnValue(50)
    mockSmsBlocked.mockReturnValue(["UZ", "NG"])
  })

  it.each([InviteMethod.SMS, InviteMethod.WHATSAPP])(
    "allows an approved partner a %s invite and returns its daily limit",
    (method) => {
      expect(check(JAMAICA, method)).toEqual({ dailyLimit: 50 })
      expect(mockDailyLimit).toHaveBeenCalledWith(ACCOUNT_ID)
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

  it("refuses a country we don't send sign-up codes to, per channel", () => {
    expect(check(UZBEKISTAN, InviteMethod.SMS)).toBeInstanceOf(ValidationError)
    expect(check(UZBEKISTAN, InviteMethod.WHATSAPP)).toBeInstanceOf(ValidationError)
    expect(check(NIGERIA, InviteMethod.SMS)).toBeInstanceOf(ValidationError)
    expect(check(NIGERIA, InviteMethod.WHATSAPP)).toEqual({ dailyLimit: 50 })
  })

  // +1 738 is in service and can sign up, but has no country in the metadata.
  it("takes a number with no country as any country with its calling code", () => {
    const newAreaCode = "+17382345678"
    expect(check(newAreaCode, InviteMethod.SMS)).toEqual({ dailyLimit: 50 })

    mockSmsBlocked.mockReturnValue(["JM"])
    expect(check(newAreaCode, InviteMethod.SMS)).toBeInstanceOf(ValidationError)
  })

  it.each([
    ["with an unassigned calling code", "+99912345678"],
    ["that is too short", "+1876555010"],
  ])("refuses a number %s", (_name, contact) => {
    expect(check(contact, InviteMethod.SMS)).toBeInstanceOf(ValidationError)
  })

  it("refuses a spelling nobody can sign up with, and says how to write it", () => {
    const result = check("+4407911123456", InviteMethod.SMS)
    expect(result).toBeInstanceOf(ValidationError)
    expect((result as ValidationError).message).toContain("+447911123456")
    expect(check("+447911123456", InviteMethod.SMS)).toEqual({ dailyLimit: 50 })
  })
})
