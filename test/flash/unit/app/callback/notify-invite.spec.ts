const mockAccountFindById = jest.fn()
jest.mock("@services/mongoose", () => ({
  AccountsRepository: () => ({ findById: mockAccountFindById }),
}))
jest.mock("@config", () => ({ getCallbackServiceConfig: () => ({ secret: "s" }) }))
const mockSendMessage = jest.fn()
jest.mock("@services/svix", () => ({
  CallbackService: () => ({ sendMessage: mockSendMessage }),
}))
const mockLogError = jest.fn()
jest.mock("@services/logger", () => ({
  baseLogger: { error: (...args: unknown[]) => mockLogError(...args), warn: jest.fn() },
}))

import { notifyInviteAccountVerified } from "@app/callback/notify-invite"
import { AccountStatus } from "@domain/accounts"
import { UnknownRepositoryError } from "@domain/errors"
import { UnknownSvixError } from "@services/svix/errors"

const PARTNER = "507f1f77bcf86cd799439011" as AccountId
const PARTNER_UUID = "5f0d9a1e-6c1b-4b0e-9a53-0d6f1f7f0c11"

const notify = () =>
  notifyInviteAccountVerified({ inviteId: "invite-1", inviterAccountId: PARTNER })

describe("notifyInviteAccountVerified", () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockAccountFindById.mockResolvedValue({
      id: PARTNER,
      uuid: PARTNER_UUID,
      status: AccountStatus.Active,
    })
    mockSendMessage.mockResolvedValue({ id: "msg_1" })
  })

  it("sends the business the invite's id and what was checked, nothing more", async () => {
    await notify()
    expect(mockAccountFindById).toHaveBeenCalledWith(PARTNER)
    expect(mockSendMessage).toHaveBeenCalledTimes(1)
    expect(mockSendMessage).toHaveBeenCalledWith({
      accountUuid: PARTNER_UUID,
      eventType: "invite.account_verified",
      payload: { inviteId: "invite-1", verification: "phone" },
      eventId: "invite.account_verified.invite-1",
    })
  })

  it("sends nothing to a locked business", async () => {
    mockAccountFindById.mockResolvedValue({
      id: PARTNER,
      uuid: PARTNER_UUID,
      status: AccountStatus.Locked,
    })
    await notify()
    expect(mockSendMessage).not.toHaveBeenCalled()
  })

  it("logs and carries on when the business can't be read", async () => {
    mockAccountFindById.mockResolvedValue(new UnknownRepositoryError("down"))
    await expect(notify()).resolves.toBeUndefined()
    expect(mockSendMessage).not.toHaveBeenCalled()
    expect(mockLogError).toHaveBeenCalledTimes(1)
  })

  it("logs and carries on when the send fails or throws", async () => {
    mockSendMessage.mockResolvedValueOnce(new UnknownSvixError("bad key"))
    await expect(notify()).resolves.toBeUndefined()
    mockSendMessage.mockRejectedValueOnce(new Error("boom"))
    await expect(notify()).resolves.toBeUndefined()
    expect(mockLogError).toHaveBeenCalledTimes(2)
  })
})
