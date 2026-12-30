import { ValidationError } from "@domain/shared"

jest.mock("@services/mongoose/models/invite", () => {
  const actual = jest.requireActual("@services/mongoose/models/invite")
  const save = jest.fn()
  const findOne = jest.fn()
  const deleteOne = jest.fn()
  const Repo: jest.Mock & Record<string, unknown> = jest
    .fn()
    .mockImplementation((data: Record<string, unknown>) => ({
      ...data,
      _id: { toString: () => "new-invite-id" },
      save,
    })) as jest.Mock & Record<string, unknown>
  Repo.findOne = findOne
  Repo.deleteOne = deleteOne
  Repo.__save = save
  Repo.__deleteOne = deleteOne
  return {
    InviteMethod: actual.InviteMethod,
    InviteStatus: actual.InviteStatus,
    InviteRepository: Repo,
  }
})

const mockAccountFindById = jest.fn()
jest.mock("@services/mongoose", () => ({
  AccountsRepository: () => ({ findById: mockAccountFindById }),
}))

const mockSendInviteNotification = jest.fn()
jest.mock("@services/notifications/invite", () => ({
  buildInviteLink: (token: string) => `https://invite.test/${token}`,
  sendInviteNotification: (args: unknown) => mockSendInviteNotification(args),
}))

const mockStrike = jest.fn()
jest.mock("@app/accounts/record-abuse-strike", () => ({
  AbuseStrikeReasons: { plantedCode: "planted-code" },
  recordAbuseStrike: (args: unknown) => mockStrike(args),
}))

const mockCreateRateLimit = jest.fn()
const mockTargetRateLimit = jest.fn()
const mockApiCreateRateLimit = jest.fn()
jest.mock("@app/invite/rate-limits", () => ({
  checkApiInviteCreateRateLimit: (args: unknown) => mockApiCreateRateLimit(args),
  checkInviteCreateRateLimit: () => mockCreateRateLimit(),
  checkInviteTargetRateLimit: () => mockTargetRateLimit(),
}))

const mockApiDailyLimit = jest.fn()
jest.mock("@config", () => ({
  ...jest.requireActual("@config"),
  getApiInviteDailyLimit: (accountId: unknown) => mockApiDailyLimit(accountId),
}))

jest.mock("@utils", () => ({
  generateInviteToken: () => ({ token: "t".repeat(40), tokenHash: "token-hash" }),
}))

import { createInvite } from "@app/invite"
import {
  InviteMethod,
  InviteStatus,
  InviteRepository,
} from "@services/mongoose/models/invite"

const inviteRepo = InviteRepository as unknown as jest.Mock & {
  findOne: jest.Mock
  __save: jest.Mock
  __deleteOne: jest.Mock
}
const mockFindOne = inviteRepo.findOne
const mockSave = inviteRepo.__save
const mockDeleteOne = inviteRepo.__deleteOne

const ACCOUNT_ID = "507f1f77bcf86cd799439011" as AccountId
const EMAIL = "friend@example.com"

const okLimits = () => {
  mockCreateRateLimit.mockResolvedValue(true)
  mockTargetRateLimit.mockResolvedValue(true)
}

describe("createInvite", () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockSendInviteNotification.mockResolvedValue(true)
  })

  it("rejects an invalid contact before checking limits", async () => {
    const result = await createInvite({
      accountId: ACCOUNT_ID,
      contact: "not-an-email",
      method: InviteMethod.EMAIL,
    })
    expect(result).toBeInstanceOf(ValidationError)
    expect(mockCreateRateLimit).not.toHaveBeenCalled()
  })

  it("refuses and strikes code in an email address", async () => {
    const result = await createInvite({
      accountId: ACCOUNT_ID,
      contact: "<svg/onload=alert(1)>@example.com",
      method: InviteMethod.EMAIL,
    })

    expect(result).toBeInstanceOf(ValidationError)
    expect(mockStrike).toHaveBeenCalledWith({
      accountId: ACCOUNT_ID,
      reason: "planted-code",
    })
    expect(mockCreateRateLimit).not.toHaveBeenCalled()
    expect(mockSave).not.toHaveBeenCalled()
  })

  it("rejects when the daily create limit is exceeded", async () => {
    mockCreateRateLimit.mockResolvedValue(new Error("limited"))
    const result = await createInvite({
      accountId: ACCOUNT_ID,
      contact: EMAIL,
      method: InviteMethod.EMAIL,
    })
    expect(result).toBeInstanceOf(ValidationError)
    expect((result as ValidationError).message).toBe("Daily invite limit exceeded")
  })

  it("rejects when the per-contact target limit is exceeded", async () => {
    mockCreateRateLimit.mockResolvedValue(true)
    mockTargetRateLimit.mockResolvedValue(new Error("limited"))
    const result = await createInvite({
      accountId: ACCOUNT_ID,
      contact: EMAIL,
      method: InviteMethod.EMAIL,
    })
    expect(result).toBeInstanceOf(ValidationError)
    expect((result as ValidationError).message).toBe(
      "This contact has already been invited by multiple users",
    )
  })

  it("rejects a duplicate pending/sent invite from the same inviter", async () => {
    okLimits()
    mockFindOne.mockResolvedValue({ _id: "existing" })
    const result = await createInvite({
      accountId: ACCOUNT_ID,
      contact: EMAIL,
      method: InviteMethod.EMAIL,
    })
    expect(result).toBeInstanceOf(ValidationError)
    expect((result as ValidationError).message).toBe(
      "This contact has already been invited",
    )
    expect(mockSave).not.toHaveBeenCalled()
    // Only an invite that can still be accepted stands in the way of a new one.
    expect(mockFindOne).toHaveBeenCalledWith(
      expect.objectContaining({ expiresAt: { $gt: expect.any(Date) } }),
    )
  })

  it("returns the account lookup error when the inviter is not found", async () => {
    okLimits()
    mockFindOne.mockResolvedValue(null)
    const notFound = new Error("account gone")
    mockAccountFindById.mockResolvedValue(notFound)
    const result = await createInvite({
      accountId: ACCOUNT_ID,
      contact: EMAIL,
      method: InviteMethod.EMAIL,
    })
    expect(result).toBe(notFound)
  })

  it("creates, notifies, and marks the invite as SENT on success", async () => {
    okLimits()
    mockFindOne.mockResolvedValue(null)
    mockAccountFindById.mockResolvedValue({ username: "alice" })

    const result = await createInvite({
      accountId: ACCOUNT_ID,
      contact: EMAIL,
      method: InviteMethod.EMAIL,
    })

    expect(result).not.toBeInstanceOf(Error)
    expect(result).toMatchObject({
      id: "new-invite-id",
      contact: EMAIL,
      method: InviteMethod.EMAIL,
      status: InviteStatus.SENT,
    })
    // constructed with the hashed token, PENDING first
    expect(inviteRepo).toHaveBeenCalledWith(
      expect.objectContaining({
        contact: EMAIL,
        tokenHash: "token-hash",
        status: InviteStatus.PENDING,
      }),
    )
    // not marked as sent with an API key, or it would earn no reward
    expect(inviteRepo.mock.calls[0][0]).not.toHaveProperty("apiKeyId")
    expect(mockApiCreateRateLimit).not.toHaveBeenCalled()
    // notification carries the inviter's username and the raw token
    expect(mockSendInviteNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        contact: EMAIL,
        senderName: "alice",
        token: "t".repeat(40),
      }),
    )
    // saved twice: once PENDING, once SENT
    expect(mockSave).toHaveBeenCalledTimes(2)
  })

  it("deletes the invite and returns an error when the notification fails to send", async () => {
    okLimits()
    mockFindOne.mockResolvedValue(null)
    mockAccountFindById.mockResolvedValue({ username: "alice" })
    mockSendInviteNotification.mockResolvedValue(false)

    const result = await createInvite({
      accountId: ACCOUNT_ID,
      contact: EMAIL,
      method: InviteMethod.EMAIL,
    })

    expect(result).toBeInstanceOf(ValidationError)
    expect((result as ValidationError).message).toBe(
      "Failed to send invitation — please try again",
    )
    // The doc is removed so the PENDING/SENT duplicate check can't block a retry.
    expect(mockDeleteOne).toHaveBeenCalledWith({
      _id: expect.objectContaining({ toString: expect.any(Function) }),
    })
    // Never marked SENT: only the initial PENDING save happened.
    expect(mockSave).toHaveBeenCalledTimes(1)
  })

  it("keeps links for partners", async () => {
    const result = await createInvite({
      accountId: ACCOUNT_ID,
      contact: "+18765550100",
      method: InviteMethod.LINK,
    })
    expect((result as ValidationError).message).toBe("Invalid invite method")
    expect(mockCreateRateLimit).not.toHaveBeenCalled()
    expect(mockSave).not.toHaveBeenCalled()
  })

  it("falls back to 'A friend' when the inviter has no username", async () => {
    okLimits()
    mockFindOne.mockResolvedValue(null)
    mockAccountFindById.mockResolvedValue({ username: null })

    await createInvite({
      accountId: ACCOUNT_ID,
      contact: EMAIL,
      method: InviteMethod.EMAIL,
    })

    expect(mockSendInviteNotification).toHaveBeenCalledWith(
      expect.objectContaining({ senderName: "A friend" }),
    )
  })
})

describe("createInvite with an API key", () => {
  const PHONE = "+18765550100"
  const API_KEY_ID = "8e8b4f60"

  const createWithKey = (overrides: Partial<Parameters<typeof createInvite>[0]> = {}) =>
    createInvite({
      accountId: ACCOUNT_ID,
      contact: PHONE,
      method: InviteMethod.LINK,
      apiKeyId: API_KEY_ID,
      ...overrides,
    })

  // The first lookup is for an invite to give back, and is sorted; the second is
  // the duplicate check.
  const mockEarlierInvite = (earlier: unknown) =>
    mockFindOne.mockReturnValueOnce({ sort: jest.fn().mockResolvedValue(earlier) })

  const expectNothingCreated = () => {
    expect(mockApiCreateRateLimit).not.toHaveBeenCalled()
    expect(mockTargetRateLimit).not.toHaveBeenCalled()
    expect(mockSave).not.toHaveBeenCalled()
    expect(mockSendInviteNotification).not.toHaveBeenCalled()
  }

  beforeEach(() => {
    jest.clearAllMocks()
    mockSendInviteNotification.mockResolvedValue(true)
    mockApiDailyLimit.mockReturnValue(50)
    mockApiCreateRateLimit.mockResolvedValue(true)
    mockTargetRateLimit.mockResolvedValue(true)
    mockFindOne.mockReset()
    mockEarlierInvite(null)
    mockFindOne.mockResolvedValue(null)
    mockAccountFindById.mockResolvedValue({ username: "acme" })
  })

  it.each([
    [InviteStatus.SENT, "first-token", "https://invite.test/first-token"],
    [InviteStatus.ACCEPTED, undefined, undefined],
  ])(
    "gives back the %s invite when asked again, with the link it had",
    async (status, linkToken, link) => {
      mockFindOne.mockReset()
      mockEarlierInvite({
        _id: { toString: () => "first-invite-id" },
        contact: PHONE,
        method: InviteMethod.LINK,
        status,
        tokenHash: "token-hash",
        linkToken,
        createdAt: new Date(),
        expiresAt: new Date(),
      })

      const result = await createWithKey()
      expect(result).toMatchObject({ id: "first-invite-id", contact: PHONE, status })
      expect((result as { link?: string }).link).toBe(link)
      expect(result).not.toHaveProperty("tokenHash")
      expect(result).not.toHaveProperty("linkToken")
      expectNothingCreated()

      // only its own API invites, and only ones still open or accepted
      expect(mockFindOne).toHaveBeenCalledWith({
        inviterId: ACCOUNT_ID,
        contact: PHONE,
        apiKeyId: { $exists: true },
        $or: [
          { status: InviteStatus.ACCEPTED },
          {
            method: InviteMethod.LINK,
            status: { $in: [InviteStatus.PENDING, InviteStatus.SENT] },
            expiresAt: { $gt: expect.any(Date) },
          },
        ],
      })
    },
  )

  it("puts no strike on the account for what its users typed", async () => {
    const result = await createWithKey({
      contact: "<script>x</script>@a.co",
      method: InviteMethod.EMAIL,
    })
    expect(result).toBeInstanceOf(ValidationError)
    expect(mockStrike).not.toHaveBeenCalled()
    expectNothingCreated()
  })

  it("returns the link, sends nothing and records which key made the invite", async () => {
    const token = "t".repeat(40)
    const result = await createWithKey()

    expect(result).toMatchObject({
      contact: PHONE,
      status: InviteStatus.SENT,
      link: `https://invite.test/${token}`,
    })
    expect(inviteRepo).toHaveBeenCalledWith(
      expect.objectContaining({
        inviterId: ACCOUNT_ID,
        apiKeyId: API_KEY_ID,
        status: InviteStatus.SENT,
        linkToken: token,
        tokenHash: "token-hash",
      }),
    )
    expect(mockSave).toHaveBeenCalledTimes(1)
    expect(mockSendInviteNotification).not.toHaveBeenCalled()
  })

  it("counts against the partner's own daily limit, not the app's", async () => {
    await createWithKey()
    expect(mockApiCreateRateLimit).toHaveBeenCalledWith({
      accountId: ACCOUNT_ID,
      dailyLimit: 50,
    })
    expect(mockCreateRateLimit).not.toHaveBeenCalled()
  })

  it("stops at the partner's daily limit", async () => {
    mockApiCreateRateLimit.mockResolvedValue(new Error("limited"))
    const result = await createWithKey()
    expect((result as ValidationError).message).toBe("Daily invite limit exceeded")
    expect(mockSave).not.toHaveBeenCalled()
  })

  it("still limits how often one person is invited", async () => {
    mockTargetRateLimit.mockResolvedValue(new Error("limited"))
    const result = await createWithKey()
    expect(result).toBeInstanceOf(ValidationError)
    expect(mockSave).not.toHaveBeenCalled()
  })

  it("refuses an account that is not an approved partner", async () => {
    mockApiDailyLimit.mockReturnValue(undefined)
    const result = await createWithKey()
    expect((result as ValidationError).message).toMatch(/not set up to send invites/)
    expectNothingCreated()
  })

  it.each([
    [InviteMethod.EMAIL, EMAIL],
    [InviteMethod.SMS, PHONE],
    [InviteMethod.WHATSAPP, PHONE],
  ])("refuses %s: Flash sends nothing for a partner", async (method, contact) => {
    const result = await createWithKey({ contact, method })
    expect((result as ValidationError).message).toMatch(/use LINK with a phone number/)
    expectNothingCreated()
  })

  it("refuses an account with no username to sign the invite", async () => {
    mockAccountFindById.mockResolvedValue({ username: undefined })
    const result = await createWithKey()
    expect((result as ValidationError).message).toMatch(/Set a username/)
    expectNothingCreated()
  })
})
