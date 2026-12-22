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
    const appendStatus = jest.fn(async ({ status }) => ({ ...account, status }))
    ;(AccountsRepository as jest.Mock).mockReturnValue({
      findById: jest.fn().mockResolvedValue(account),
      appendStatus,
    })
    return appendStatus
  }

  beforeEach(() => {
    jest.clearAllMocks()
    ;(revokeAllSessions as jest.Mock).mockResolvedValue(true)
  })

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

describe("updateAccountStatus ends the sessions of an account that loses access", () => {
  const appendStatus = jest.fn()
  const revoke = revokeAllSessions as jest.Mock

  const setStatus = (from: string, to: string) => {
    const account = { id: ACCOUNT_ID, kratosUserId: "user-id", status: from }
    ;(AccountsRepository as jest.Mock).mockReturnValue({
      findById: jest.fn().mockResolvedValue(account),
      appendStatus,
    })
    return updateAccountStatus({ id: ACCOUNT_ID, status: to })
  }

  beforeEach(() => {
    jest.clearAllMocks()
    appendStatus.mockImplementation(async ({ status }) => ({
      id: ACCOUNT_ID,
      kratosUserId: "user-id",
      status,
    }))
    revoke.mockResolvedValue(true)
  })

  it.each(["locked", "closed"])("deletes them after %s is saved", async (status) => {
    await setStatus("active", status)
    expect(revoke).toHaveBeenCalledWith("user-id")
    expect(appendStatus.mock.invocationCallOrder[0]).toBeLessThan(
      revoke.mock.invocationCallOrder[0],
    )
  })

  it("leaves them alone when access does not change", async () => {
    await setStatus("active", "active")
    await setStatus("active", "pending")
    expect(revoke).not.toHaveBeenCalled()
  })

  it("leaves them alone when the lock was not saved", async () => {
    appendStatus.mockResolvedValueOnce(new Error("mongo down"))
    await setStatus("active", "locked")
    expect(revoke).not.toHaveBeenCalled()
  })

  it("reports the lock, tells the owner and records the fault when Kratos is down", async () => {
    revoke.mockResolvedValue(new Error("kratos down"))
    expect(await setStatus("active", "locked")).not.toBeInstanceOf(Error)
    expect(notifySecurityEvent).toHaveBeenCalled()
    expect(recordExceptionInCurrentSpan).toHaveBeenCalled()
  })

  it("deletes sessions that survived the lock before lifting it", async () => {
    await setStatus("locked", "active")
    expect(revoke.mock.invocationCallOrder[0]).toBeLessThan(
      appendStatus.mock.invocationCallOrder[0],
    )
  })

  it("does not lift the lock when they cannot be deleted", async () => {
    revoke.mockResolvedValue(new Error("kratos down"))
    expect(await setStatus("locked", "active")).toBeInstanceOf(Error)
    expect(appendStatus).not.toHaveBeenCalled()
    expect(notifySecurityEvent).not.toHaveBeenCalled()
  })
})
