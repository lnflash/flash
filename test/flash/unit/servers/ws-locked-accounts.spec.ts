import { UnknownRepositoryError } from "@domain/errors"
import { FORBIDDEN_CLOSE_CODE, LockedAccountSockets } from "@servers/ws-locked-accounts"

const mockListEndedIds = jest.fn()
jest.mock("@services/mongoose", () => ({
  AccountsRepository: () => ({
    listAccessEndedIds: (ids: AccountId[]) => mockListEndedIds(ids),
  }),
}))

jest.mock("@services/logger", () => ({ baseLogger: { warn: jest.fn() } }))

jest.mock("@services/tracing", () => ({ recordExceptionInCurrentSpan: jest.fn() }))

const alice = "alice" as AccountId
const mallory = "mallory" as AccountId
const socket = () => ({ close: jest.fn() })

describe("LockedAccountSockets", () => {
  beforeEach(() => {
    mockListEndedIds.mockReset()
    mockListEndedIds.mockResolvedValue([])
  })

  it("closes every connection of a locked account and no other", async () => {
    const sockets = LockedAccountSockets()
    const [phone, laptop, other] = [socket(), socket(), socket()]
    sockets.track(phone, mallory)
    sockets.track(laptop, mallory)
    sockets.track(other, alice)
    mockListEndedIds.mockResolvedValue([mallory])

    expect(await sockets.sweep()).toBe(2)

    expect(mockListEndedIds).toHaveBeenCalledWith([mallory, alice])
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
    expect(mockListEndedIds).not.toHaveBeenCalled()
  })

  it("keeps the connection for the next sweep when the read fails", async () => {
    const sockets = LockedAccountSockets()
    const phone = socket()
    sockets.track(phone, mallory)
    mockListEndedIds.mockResolvedValueOnce(new UnknownRepositoryError("mongo down"))

    expect(await sockets.sweep()).toBe(0)
    expect(phone.close).not.toHaveBeenCalled()

    mockListEndedIds.mockResolvedValue([mallory])
    expect(await sockets.sweep()).toBe(1)
  })
})
