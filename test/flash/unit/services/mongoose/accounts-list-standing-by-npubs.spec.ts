import { Types } from "mongoose"

import { RepositoryError } from "@domain/errors"
import { baseLogger } from "@services/logger"
import { AccountsRepository } from "@services/mongoose/accounts"

const find = jest.fn()
const lean = jest.fn()

jest.mock("@services/mongoose/schema", () => ({
  Account: { find: (...args: unknown[]) => find(...args) },
}))

const ALICE = ("npub1" + "q".repeat(58)) as Npub
const BOB = ("npub1" + "p".repeat(58)) as Npub

const SIGNED_UP = new Date("2023-05-01T12:00:00.000Z")

const record = (npub: Npub, over: Record<string, unknown> = {}) => ({
  _id: Types.ObjectId.createFromTime(SIGNED_UP.getTime() / 1000),
  id: "5a9f6f45-0a3a-4b0a-9f3e-1e0f9b1b1b1b",
  npub,
  level: 2,
  statusHistory: [{ status: "active", updatedAt: SIGNED_UP }],
  created_at: new Date("2024-02-03T04:05:06.789Z"),
  ...over,
})

describe("AccountsRepository.listStandingByNpubs", () => {
  beforeEach(() => {
    find.mockReset().mockReturnValue({ lean })
    lean.mockReset().mockResolvedValue([])
  })

  it("asks for the whole list in one lean query of six fields", async () => {
    // The `$type` beside the `$in` is what lets mongo use the unique index on
    // npub, which is partial on that predicate. A mocked model cannot show the
    // plan: test/flash/integration/accounts/nostr-accounts.spec.ts does.
    await AccountsRepository().listStandingByNpubs([ALICE, BOB])

    expect(find).toHaveBeenCalledTimes(1)
    expect(find).toHaveBeenCalledWith(
      { npub: { $in: [ALICE, BOB], $type: "string" } },
      { _id: 1, id: 1, npub: 1, level: 1, statusHistory: 1, created_at: 1 },
    )
    expect(lean).toHaveBeenCalledTimes(1)
  })

  it("does not query for an empty list", async () => {
    expect(await AccountsRepository().listStandingByNpubs([])).toStrictEqual([])
    expect(find).not.toHaveBeenCalled()
  })

  it("gives each record as stored", async () => {
    const stored = record(ALICE)
    lean.mockResolvedValue([stored])

    expect(await AccountsRepository().listStandingByNpubs([ALICE, BOB])).toStrictEqual([
      {
        npub: ALICE,
        uuid: stored.id,
        createdAt: stored.created_at,
        level: 2,
        statusHistory: stored.statusHistory,
      },
    ])
  })

  it("gives a record that lacks a level, a history or a date, with what it has", async () => {
    lean.mockResolvedValue([
      record(ALICE, {
        level: undefined,
        statusHistory: undefined,
        created_at: undefined,
      }),
    ])

    expect(await AccountsRepository().listStandingByNpubs([ALICE])).toStrictEqual([
      {
        npub: ALICE,
        uuid: "5a9f6f45-0a3a-4b0a-9f3e-1e0f9b1b1b1b",
        createdAt: SIGNED_UP,
        level: undefined,
        statusHistory: [],
      },
    ])
  })

  describe("a record that cannot be named", () => {
    let logged: jest.SpyInstance

    beforeEach(() => {
      logged = jest.spyOn(baseLogger, "error").mockImplementation(() => undefined)
    })

    afterEach(() => logged.mockRestore())

    it.each([
      ["no uuid", undefined],
      ["an empty uuid", ""],
      ["a uuid that is not a string", 7],
    ])("is left out, and the others are given: %s", async (_name, id) => {
      const whole = record(ALICE)
      const nameless = record(BOB, { id })
      lean.mockResolvedValue([nameless, whole])

      const records = await AccountsRepository().listStandingByNpubs([ALICE, BOB])

      expect(records).toStrictEqual([
        {
          npub: ALICE,
          uuid: whole.id,
          createdAt: whole.created_at,
          level: 2,
          statusHistory: whole.statusHistory,
        },
      ])
    })

    it("is logged by its database id, without its npub", async () => {
      const nameless = record(BOB, { id: undefined })
      lean.mockResolvedValue([record(ALICE), nameless])

      await AccountsRepository().listStandingByNpubs([ALICE, BOB])

      expect(logged).toHaveBeenCalledTimes(1)
      expect(logged.mock.calls[0][0]).toStrictEqual({ accountId: `${nameless._id}` })
      expect(JSON.stringify(logged.mock.calls)).not.toContain(BOB)
    })

    it("is not logged when every record has its uuid", async () => {
      lean.mockResolvedValue([record(ALICE), record(BOB)])

      await AccountsRepository().listStandingByNpubs([ALICE, BOB])

      expect(logged).not.toHaveBeenCalled()
    })
  })

  it("returns the error when the query fails, and does not throw it", async () => {
    lean.mockRejectedValue(new Error("MongoNetworkTimeoutError: connection timed out"))

    await expect(
      AccountsRepository().listStandingByNpubs([ALICE]),
    ).resolves.toBeInstanceOf(RepositoryError)
  })

  it("returns the error when the query cannot be built", async () => {
    find.mockImplementation(() => {
      throw new Error("Cast to string failed")
    })

    await expect(
      AccountsRepository().listStandingByNpubs([ALICE]),
    ).resolves.toBeInstanceOf(RepositoryError)
  })
})
