import { Types } from "mongoose"

import { AccountsRepository } from "@services/mongoose/accounts"
import { Account } from "@services/mongoose/schema"

const SIGNED_UP = new Date("2023-05-01T12:00:00.000Z")

const stored = {
  _id: Types.ObjectId.createFromTime(SIGNED_UP.getTime() / 1000),
  statusHistory: [{ status: "active" }],
}

describe("the creation date of an account", () => {
  afterEach(() => jest.restoreAllMocks())

  const read = async (record: Record<string, unknown>) => {
    jest.spyOn(Account, "findOne").mockResolvedValue(Account.hydrate(record))
    const account = await AccountsRepository().findById(
      stored._id.toString() as AccountId,
    )
    if (account instanceof Error) throw account
    return account.createdAt
  }

  it("is the stored one", async () => {
    const created_at = new Date("2024-02-03T04:05:06.789Z")
    expect(await read({ ...stored, created_at })).toEqual(created_at)
  })

  it("comes from the id, not from now, when none is stored", async () => {
    expect(await read(stored)).toEqual(SIGNED_UP)
  })
})
