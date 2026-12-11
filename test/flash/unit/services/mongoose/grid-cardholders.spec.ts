import { setCardholderDollarAccount } from "@services/mongoose/grid-cardholders"
import * as schema from "@services/mongoose/schema"

type Row = { customerId: string; internalAccountId?: string | null; updatedAt?: Date }

// The two queries the write sends, answered from one in-memory row with MongoDB's rules for
// the filter it uses: `$eq` on customerId, and `$in: [null, ""]`, where null also matches a
// missing field.
const fakeCollection = (row: Row) => {
  const matches = (filter: Record<string, { $eq?: string; $in?: unknown[] }>) => {
    if (row.customerId !== filter.customerId.$eq) return false
    const held = filter.internalAccountId?.$in
    return held === undefined || held.includes(row.internalAccountId ?? null)
  }
  jest.spyOn(schema.GridCardholder, "findOneAndUpdate").mockImplementation(((
    filter: never,
    update: { $set: Partial<Row> },
  ) => {
    if (!matches(filter)) return Promise.resolve(null)
    Object.assign(row, update.$set)
    return Promise.resolve({ ...row })
  }) as never)
  jest
    .spyOn(schema.GridCardholder, "findOne")
    .mockImplementation(((filter: never) =>
      Promise.resolve(matches(filter) ? { ...row } : null)) as never)
}

describe("setCardholderDollarAccount", () => {
  beforeEach(() => {
    jest.spyOn(schema, "ensureGridIndexes").mockResolvedValue(undefined)
  })
  afterEach(() => jest.restoreAllMocks())

  it("two writes with different ids keep the first and both return it", async () => {
    const row: Row = { customerId: "Customer:1" }
    fakeCollection(row)

    const first = await setCardholderDollarAccount("Customer:1", "Account:first")
    const second = await setCardholderDollarAccount("Customer:1", "Account:second")

    expect(first).toMatchObject({ internalAccountId: "Account:first" })
    expect(second).toMatchObject({ internalAccountId: "Account:first" })
    expect(row.internalAccountId).toBe("Account:first")
  })

  it("only matches a row with no id stored", async () => {
    const row: Row = { customerId: "Customer:1" }
    fakeCollection(row)
    await setCardholderDollarAccount("Customer:1", "Account:first")

    const [filter] = (schema.GridCardholder.findOneAndUpdate as jest.Mock).mock.calls[0]
    expect(filter).toEqual({
      customerId: { $eq: "Customer:1" },
      internalAccountId: { $in: [null, ""] },
    })
  })

  it("an unknown customer is not found", async () => {
    fakeCollection({ customerId: "Customer:1" })
    const result = await setCardholderDollarAccount("Customer:2", "Account:first")
    expect(result).toBeInstanceOf(Error)
  })
})
