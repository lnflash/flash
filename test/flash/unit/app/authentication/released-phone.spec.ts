import { refusePhoneReleasedByLockedAccount } from "@app/authentication/released-phone"

import {
  CouldNotFindAccountFromKratosIdError,
  InactiveAccountError,
  RepositoryError,
} from "@domain/errors"

import { AccountsRepository, UsersRepository } from "@services/mongoose"

jest.mock("@services/mongoose", () => ({
  AccountsRepository: jest.fn(),
  UsersRepository: jest.fn(),
}))

jest.mock("@services/tracing", () => ({ addAttributesToCurrentSpan: jest.fn() }))

const phone = "+18765550100" as PhoneNumber

const account = (...statuses: string[]) => ({
  status: statuses[statuses.length - 1],
  statusHistory: statuses.map((status) => ({ status })),
})

describe("refusePhoneReleasedByLockedAccount", () => {
  const listByDeletedPhone = jest.fn()
  const findByUserId = jest.fn()

  beforeEach(() => {
    jest.clearAllMocks()
    ;(UsersRepository as jest.Mock).mockReturnValue({ listByDeletedPhone })
    ;(AccountsRepository as jest.Mock).mockReturnValue({ findByUserId })
    listByDeletedPhone.mockResolvedValue([{ id: "previous-holder" }])
  })

  it("passes a number no account ever released", async () => {
    listByDeletedPhone.mockResolvedValue([])

    expect(await refusePhoneReleasedByLockedAccount(phone)).toBe(true)
    expect(listByDeletedPhone).toHaveBeenCalledWith(phone)
    expect(findByUserId).not.toHaveBeenCalled()
  })

  it.each([
    ["locked", account("active", "locked")],
    ["closed while locked", account("active", "locked", "closed")],
    ["closed twice after a lock", account("active", "locked", "closed", "closed")],
  ])("refuses a number released by an account that is %s", async (_, previous) => {
    findByUserId.mockResolvedValue(previous)

    expect(await refusePhoneReleasedByLockedAccount(phone)).toBeInstanceOf(
      InactiveAccountError,
    )
    expect(findByUserId).toHaveBeenCalledWith("previous-holder")
  })

  it.each([
    ["active", account("active")],
    ["closed by its owner", account("active", "closed")],
    ["unlocked again", account("active", "locked", "active")],
    [
      "closed by its owner after an unlock",
      account("active", "locked", "active", "closed"),
    ],
  ])("passes a number released by an account that is %s", async (_, previous) => {
    findByUserId.mockResolvedValue(previous)

    expect(await refusePhoneReleasedByLockedAccount(phone)).toBe(true)
  })

  it("checks every previous holder, not only the first", async () => {
    listByDeletedPhone.mockResolvedValue([{ id: "a" }, { id: "b" }, { id: "c" }])
    findByUserId
      .mockResolvedValueOnce(new CouldNotFindAccountFromKratosIdError())
      .mockResolvedValueOnce(account("active", "closed"))
      .mockResolvedValueOnce(account("active", "locked"))

    expect(await refusePhoneReleasedByLockedAccount(phone)).toBeInstanceOf(
      InactiveAccountError,
    )
  })

  it("refuses when either lookup fails", async () => {
    const down = new RepositoryError("mongo down")
    findByUserId.mockResolvedValue(down)
    expect(await refusePhoneReleasedByLockedAccount(phone)).toBe(down)

    listByDeletedPhone.mockResolvedValue(down)
    expect(await refusePhoneReleasedByLockedAccount(phone)).toBe(down)
  })
})
