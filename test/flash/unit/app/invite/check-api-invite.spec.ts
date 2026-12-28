const mockDailyLimit = jest.fn()
jest.mock("@config", () => ({
  getApiInviteDailyLimit: (accountId: unknown) => mockDailyLimit(accountId),
  getSmsAuthBlockedCountries: () => ["UZ", "NG"],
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

  it("refuses a number whose country can't be told", () => {
    expect(check("+99912345678", InviteMethod.SMS)).toBeInstanceOf(ValidationError)
  })
})
