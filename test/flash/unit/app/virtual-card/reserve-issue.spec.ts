import { reserveIssueWith } from "@app/virtual-card/reserve-issue"
import { GridCardExistsError, GridUnavailableError } from "@services/grid/errors"

import { createMemoryIssueStore } from "./memory-issue-store"

const ok = <T>(value: T): Exclude<T, Error> => {
  if (value instanceof Error) throw value
  return value as Exclude<T, Error>
}

const inserts = (store: ReturnType<typeof createMemoryIssueStore>) =>
  store.calls.filter((call) => call.method === "insertPending")

describe("reserveIssueWith", () => {
  it("a first issue reserves key 1", async () => {
    const memory = createMemoryIssueStore()
    const result = ok(await reserveIssueWith(memory.store, "a"))
    expect(result).toEqual({ issueKey: "flash-card-a-1", reused: false })
    expect(memory.rows).toHaveLength(1)
    expect(memory.rows[0]).toMatchObject({
      accountId: "a",
      issueKey: "flash-card-a-1",
      status: "PENDING",
      live: true,
    })
  })

  it("a PENDING row is reused with its key", async () => {
    const memory = createMemoryIssueStore()
    ok(await reserveIssueWith(memory.store, "a"))
    memory.calls.length = 0
    const again = ok(await reserveIssueWith(memory.store, "a"))
    expect(again).toEqual({ issueKey: "flash-card-a-1", reused: true })
    expect(inserts(memory)).toHaveLength(0)
    expect(memory.rows).toHaveLength(1)
  })

  it("a live card with a card id is refused", async () => {
    const memory = createMemoryIssueStore()
    memory.rows.push({
      accountId: "a",
      issueKey: "flash-card-a-1",
      cardId: "Card:1",
      status: "ACTIVE",
      live: true,
      createdAt: new Date(),
    })
    const result = await reserveIssueWith(memory.store, "a")
    expect(result).toBeInstanceOf(GridCardExistsError)
    expect(inserts(memory)).toHaveLength(0)
  })

  it("after a closed card the next key is 2", async () => {
    const memory = createMemoryIssueStore()
    memory.rows.push({
      accountId: "a",
      issueKey: "flash-card-a-1",
      cardId: "Card:1",
      status: "CLOSED",
      live: false,
      createdAt: new Date(),
    })
    const result = ok(await reserveIssueWith(memory.store, "a"))
    expect(result).toEqual({ issueKey: "flash-card-a-2", reused: false })
    expect(memory.rows).toHaveLength(2)
  })

  it("two concurrent reservations get one row and the same key", async () => {
    const memory = createMemoryIssueStore({ barrier: 2 })
    const [first, second] = await Promise.all([
      reserveIssueWith(memory.store, "a"),
      reserveIssueWith(memory.store, "a"),
    ])
    const results = [ok(first), ok(second)]
    expect(results.map((r) => r.issueKey)).toEqual(["flash-card-a-1", "flash-card-a-1"])
    expect(results.map((r) => r.reused).sort()).toEqual([false, true])
    expect(inserts(memory)).toHaveLength(2)
    expect(memory.rows).toHaveLength(1)
  })

  it("after a duplicate a racing row with a card id is reused", async () => {
    const memory = createMemoryIssueStore()
    // The racer's row appears between step 1 and step 3, already holding a card id.
    const findLive = memory.store.findLive
    let first = true
    memory.store.findLive = async (accountId) => {
      const seen = await findLive(accountId)
      if (first) {
        first = false
        memory.rows.push({
          accountId: "a",
          issueKey: "flash-card-a-1",
          cardId: "Card:1",
          status: "ACTIVE",
          live: true,
          createdAt: new Date(),
        })
      }
      return seen
    }
    const result = ok(await reserveIssueWith(memory.store, "a"))
    expect(result).toEqual({ issueKey: "flash-card-a-1", reused: true })
    expect(inserts(memory)).toHaveLength(1)
    expect(memory.rows).toHaveLength(1)
  })

  it("a stale count that hits a closed key recounts", async () => {
    const memory = createMemoryIssueStore({ staleCountOnce: true })
    memory.rows.push({
      accountId: "a",
      issueKey: "flash-card-a-1",
      cardId: "Card:1",
      status: "CLOSED",
      live: false,
      createdAt: new Date(),
    })
    const result = ok(await reserveIssueWith(memory.store, "a"))
    expect(result).toEqual({ issueKey: "flash-card-a-2", reused: false })
    expect(memory.rows).toHaveLength(2)
    expect(inserts(memory).map((c) => c.issueKey)).toEqual([
      "flash-card-a-1",
      "flash-card-a-2",
    ])
  })

  it("three rounds without a key give GridUnavailableError", async () => {
    const memory = createMemoryIssueStore({ alwaysDuplicate: true })
    const result = await reserveIssueWith(memory.store, "a")
    expect(result).toBeInstanceOf(GridUnavailableError)
    expect(inserts(memory)).toHaveLength(3)
    expect(memory.rows).toHaveLength(0)
  })

  it("a repository error is returned as is", async () => {
    const memory = createMemoryIssueStore()
    const failure = new Error("db down")
    memory.store.countClosed = async () => failure
    expect(await reserveIssueWith(memory.store, "a")).toBe(failure)
  })
})
