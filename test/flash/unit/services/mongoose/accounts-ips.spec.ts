jest.mock("@services/mongoose/schema", () => ({
  AccountIps: { updateOne: jest.fn() },
}))

import { PersistError } from "@domain/errors"
import { AccountsIpsRepository } from "@services/mongoose/accounts-ips"
import { AccountIps } from "@services/mongoose/schema"

const updateOne = AccountIps.updateOne as unknown as jest.Mock

const accountIp: AccountIPNew = {
  accountId: "5e9f8f8f8f8f8f8f8f8f8f8f" as AccountId,
  ip: "203.0.113.7" as IpAddress,
  metadata: undefined,
}

describe("AccountsIpsRepository.update", () => {
  it.each([
    ["a new address", { upsertedCount: 1, matchedCount: 0, modifiedCount: 0 }],
    ["a known address", { upsertedCount: 0, matchedCount: 1, modifiedCount: 1 }],
    // Two requests in the same millisecond write the same lastConnection.
    [
      "a known address with nothing to change",
      { upsertedCount: 0, matchedCount: 1, modifiedCount: 0 },
    ],
  ])("succeeds for %s", async (_name, result) => {
    updateOne.mockResolvedValue(result)
    expect(await AccountsIpsRepository().update(accountIp)).toBe(true)
  })

  it("fails when nothing was stored", async () => {
    updateOne.mockResolvedValue({ upsertedCount: 0, matchedCount: 0, modifiedCount: 0 })
    expect(await AccountsIpsRepository().update(accountIp)).toBeInstanceOf(PersistError)
  })
})
