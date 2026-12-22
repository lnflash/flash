import { UnknownRepositoryError } from "@domain/errors"
import { FORBIDDEN_CLOSE_CODE, LockedAccountSockets } from "@servers/ws-locked-accounts"

const mockListLockedIds = jest.fn()
jest.mock("@services/mongoose", () => ({
  AccountsRepository: () => ({
    listLockedIds: (ids: AccountId[]) => mockListLockedIds(ids),
  }),
}))

jest.mock("@services/logger", () => ({ baseLogger: { warn: jest.fn() } }))

jest.mock("@services/tracing", () => ({ recordExceptionInCurrentSpan: jest.fn() }))

const alice = "alice" as AccountId
const mallory = "mallory" as AccountId
const socket = () => ({ close: jest.fn() })

describe("LockedAccountSockets", () => {
  beforeEach(() => {
    mockListLockedIds.mockReset()
    mockListLockedIds.mockResolvedValue([])
  })

  it("closes every connection of a locked account and no other", async () => {
    const sockets = LockedAccountSockets()
    const [phone, laptop, other] = [socket(), socket(), socket()]
    sockets.track(phone, mallory)
    sockets.track(laptop, mallory)
    sockets.track(other, alice)
    mockListLockedIds.mockResolvedValue([mallory])

    expect(await sockets.sweep()).toBe(2)

    expect(mockListLockedIds).toHaveBeenCalledWith([mallory, alice])
    expect(phone.close).toHaveBeenCalledWith(FORBIDDEN_CLOSE_CODE, "Forbidden")
    expect(laptop.close).toHaveBeenCalledWith(FORBIDDEN_CLOSE_CODE, "Forbidden")
    expect(other.close).not.toHaveBeenCalled()
  })

  it("asks nothing once the connections are gone", async () => {
    const sockets = LockedAccountSockets()
    const phone = socket()
    sockets.track(phone, mallory)
    sockets.untrack(phone)

    expect(await sockets.sweep()).toBe(0)
    expect(mockListLockedIds).not.toHaveBeenCalled()
  })

  it("keeps the connection for the next sweep when the read fails", async () => {
    const sockets = LockedAccountSockets()
    const phone = socket()
    sockets.track(phone, mallory)
    mockListLockedIds.mockResolvedValueOnce(new UnknownRepositoryError("mongo down"))

    expect(await sockets.sweep()).toBe(0)
    expect(phone.close).not.toHaveBeenCalled()

    mockListLockedIds.mockResolvedValue([mallory])
    expect(await sockets.sweep()).toBe(1)
  })
})
