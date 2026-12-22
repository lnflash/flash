import { updateAccountStatus } from "@app/accounts/update-account-status"
import { notifySecurityEvent } from "@app/notifications/send-security-notification"
import { revokeAllSessions } from "@services/kratos"
import { AccountsRepository } from "@services/mongoose"
import { recordExceptionInCurrentSpan } from "@services/tracing"

jest.mock("@services/mongoose", () => ({ AccountsRepository: jest.fn() }))

jest.mock("@app/notifications/send-security-notification", () => ({
  ...jest.requireActual("@app/notifications/send-security-notification"),
  notifySecurityEvent: jest.fn(),
}))

jest.mock("@services/kratos", () => ({ revokeAllSessions: jest.fn() }))

jest.mock("@services/tracing", () => ({ recordExceptionInCurrentSpan: jest.fn() }))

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

describe("updateAccountStatus ends a locked account's sessions", () => {
  const account = { id: ACCOUNT_ID, kratosUserId: "user-id", statusHistory: [] }
  const update = jest.fn()

  beforeEach(() => {
    jest.clearAllMocks()
    update.mockImplementation(async (a) => a)
    ;(revokeAllSessions as jest.Mock).mockResolvedValue(true)
    ;(AccountsRepository as jest.Mock).mockReturnValue({
      findById: jest.fn(async () => ({ ...account, status: "active" })),
      update,
    })
  })

  it("deletes the sessions after the lock is saved", async () => {
    await updateAccountStatus({ id: ACCOUNT_ID, status: "locked" })
    expect(revokeAllSessions).toHaveBeenCalledWith("user-id")
    expect(update.mock.invocationCallOrder[0]).toBeLessThan(
      (revokeAllSessions as jest.Mock).mock.invocationCallOrder[0],
    )
  })

  it("leaves sessions alone for any other status", async () => {
    await updateAccountStatus({ id: ACCOUNT_ID, status: "active" })
    await updateAccountStatus({ id: ACCOUNT_ID, status: "pending" })
    expect(revokeAllSessions).not.toHaveBeenCalled()
  })

  it("leaves sessions alone when the lock was not saved", async () => {
    update.mockResolvedValueOnce(new Error("mongo down"))
    await updateAccountStatus({ id: ACCOUNT_ID, status: "locked" })
    expect(revokeAllSessions).not.toHaveBeenCalled()
  })

  it("still reports the lock, and records the fault, when Kratos is down", async () => {
    ;(revokeAllSessions as jest.Mock).mockResolvedValue(new Error("kratos down"))
    const result = await updateAccountStatus({ id: ACCOUNT_ID, status: "locked" })
    expect(result).not.toBeInstanceOf(Error)
    expect(recordExceptionInCurrentSpan).toHaveBeenCalled()
  })
})
