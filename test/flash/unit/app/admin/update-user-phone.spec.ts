import { updateUserPhone } from "@app/admin/update-user-phone"

import { CouldNotFindUserFromPhoneError } from "@domain/errors"

const mockFindUserById = jest.fn()
const mockUpdateUser = jest.fn()
const mockUpdatePhone = jest.fn()

jest.mock("@app/accounts", () => ({ markAccountForDeletion: jest.fn() }))

jest.mock("@services/kratos", () => ({
  AuthWithPhonePasswordlessService: () => ({
    updatePhone: (...args: unknown[]) => mockUpdatePhone(...args),
  }),
}))

jest.mock("@services/mongoose/accounts", () => ({
  AccountsRepository: () => ({
    findByUuid: jest
      .fn()
      .mockResolvedValue({ id: "account-id", kratosUserId: "user-id" }),
  }),
}))

jest.mock("@services/mongoose/users", () => ({
  UsersRepository: () => ({
    findByPhone: jest.fn().mockResolvedValue(new CouldNotFindUserFromPhoneError()),
    findById: (...args: unknown[]) => mockFindUserById(...args),
    update: (...args: unknown[]) => mockUpdateUser(...args),
  }),
}))

jest.mock("@services/tracing", () => ({ addAttributesToCurrentSpan: jest.fn() }))

const change = (phone: string) =>
  updateUserPhone({
    accountUuid: "11111111-1111-4111-8111-111111111111",
    phone: phone as PhoneNumber,
    updatedByUserId: "admin-id" as UserId,
  })

describe("updateUserPhone keeps the replaced number on record", () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockUpdateUser.mockResolvedValue({})
    mockUpdatePhone.mockResolvedValue({})
  })

  it.each([
    ["the first change", undefined, ["+18765550100"]],
    ["a later change", ["+18765550199"], ["+18765550199", "+18765550100"]],
  ])("on %s", async (_, before, after) => {
    mockFindUserById.mockResolvedValue({ phone: "+18765550100", deletedPhones: before })

    expect(await change("+18765550101")).not.toBeInstanceOf(Error)
    expect(mockUpdateUser).toHaveBeenCalledWith(
      expect.objectContaining({ phone: "+18765550101", deletedPhones: after }),
    )
  })

  it.each([
    ["had no phone", undefined],
    ["already has this phone", "+18765550101"],
  ])("records nothing when the user %s", async (_, phone) => {
    mockFindUserById.mockResolvedValue({ phone })

    expect(await change("+18765550101")).not.toBeInstanceOf(Error)
    expect(mockUpdateUser).toHaveBeenCalledWith({ phone: "+18765550101" })
  })
})
