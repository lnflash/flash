import { reserveIssue } from "@app/virtual-card/reserve-issue"
import { GridCard as GridCardModel } from "@services/mongoose/schema"

const accountIds: string[] = []

describe("reserveIssue on Mongo", () => {
  afterAll(async () => {
    await GridCardModel.deleteMany({ accountId: { $in: accountIds } })
  })

  it("two reservations at once give one row and one key", async () => {
    const accountId = `acct-reserve-${Date.now()}`
    accountIds.push(accountId)

    const [first, second] = await Promise.all([
      reserveIssue(accountId),
      reserveIssue(accountId),
    ])
    if (first instanceof Error) throw first
    if (second instanceof Error) throw second

    expect(first.issueKey).toBe(`flash-card-${accountId}-1`)
    expect(second.issueKey).toBe(first.issueKey)
    expect([first.reused, second.reused].sort()).toEqual([false, true])

    const rows = await GridCardModel.find({ accountId: { $eq: accountId } })
    expect(rows).toHaveLength(1)
    expect(rows[0].issueKey).toBe(first.issueKey)
    expect(rows[0].live).toBe(true)
  })
})
