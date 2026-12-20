import { updateAccountStatus } from "@app/accounts/update-account-status"
import { notifySecurityEvent } from "@app/notifications/send-security-notification"
import { AccountsRepository } from "@services/mongoose"

jest.mock("@services/mongoose", () => ({ AccountsRepository: jest.fn() }))

jest.mock("@app/notifications/send-security-notification", () => ({
  ...jest.requireActual("@app/notifications/send-security-notification"),
  notifySecurityEvent: jest.fn(),
}))

const ACCOUNT_ID = "65a1b2c3d4e5f6a7b8c9d0e1"

describe("updateAccountStatus tells the owner about locks", () => {
  const setUp = (status: string) => {
    const account = { id: ACCOUNT_ID, kratosUserId: "user-id", status, statusHistory: [] }
    const update = jest.fn(async (a) => a)
    ;(AccountsRepository as jest.Mock).mockReturnValue({
      findById: jest.fn().mockResolvedValue(account),
      update,
    })
    return update
  }

  beforeEach(() => jest.clearAllMocks())

  it("sends accountLocked when an active account is locked", async () => {
    setUp("active")
    await updateAccountStatus({ id: ACCOUNT_ID, status: "locked" })
    expect(notifySecurityEvent).toHaveBeenCalledWith({
      userId: "user-id",
      kind: "accountLocked",
    })
  })

  it("sends accountUnlocked when a lock is lifted", async () => {
    setUp("locked")
    await updateAccountStatus({ id: ACCOUNT_ID, status: "active" })
    expect(notifySecurityEvent).toHaveBeenCalledWith({
      userId: "user-id",
      kind: "accountUnlocked",
    })
  })

  it("sends nothing when the status does not change or is not a lock", async () => {
    setUp("locked")
    await updateAccountStatus({ id: ACCOUNT_ID, status: "locked" })
    setUp("active")
    await updateAccountStatus({ id: ACCOUNT_ID, status: "closed" })
    expect(notifySecurityEvent).not.toHaveBeenCalled()
  })

  it("sends nothing when the save fails", async () => {
    const update = setUp("active")
    update.mockResolvedValueOnce(new Error("mongo down") as never)
    await updateAccountStatus({ id: ACCOUNT_ID, status: "locked" })
    expect(notifySecurityEvent).not.toHaveBeenCalled()
  })
})
