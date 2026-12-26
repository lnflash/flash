/**
 * getNostrAccounts, from the stored documents to the answer. Only the model's
 * `find` is stubbed, with documents shaped as a lean, projected read returns
 * them, so the repository's mapping and the domain rules run for real.
 */
import { randomBytes, randomUUID } from "crypto"

import { Types } from "mongoose"
import { nip19 } from "nostr-tools"

import { getNostrAccounts } from "@app/accounts/nostr-accounts"
import { ValidationError } from "@domain/shared"
import { baseLogger } from "@services/logger"
import { Account } from "@services/mongoose/schema"

// The real accounts repository, without the other repositories that the barrel
// loads with it.
jest.mock("@services/mongoose", () => ({
  AccountsRepository: jest.requireActual("@services/mongoose/accounts")
    .AccountsRepository,
}))

// The two example keys of NIP-19, in both forms. They are written out so the
// conversion is checked against the specification and not against itself.
const ALICE = "3bf0c63fcb93463407af97a5e5ee64fa883d107ef9e558472c4eb9aaaefa459d"
const ALICE_NPUB = "npub180cvv07tjdrrgpa0j7j7tmnyl2yr6yr7l8j4s3evf6u64th6gkwsyjh6w6"
const BOB = "7e7e9c42a91bfef19fa929e5fda1b72e0ebc1a4c1141673e2794234d86addf4e"
const BOB_NPUB = "npub10elfcs4fr0l0r8af98jlmgdh9c8tcxjvz9qkw038js35mp4dma8qzvjptg"

const SIGNED_UP = new Date("2026-03-01T12:00:00.000Z")
const at = (iso: string) => new Date(iso)

type Stored = Record<string, unknown> & { npub: string }

const stored = (npub: string, over: Record<string, unknown> = {}): Stored => ({
  _id: new Types.ObjectId(),
  id: randomUUID(),
  npub,
  level: 1,
  statusHistory: [{ status: "active", updatedAt: SIGNED_UP }],
  created_at: SIGNED_UP,
  ...over,
})

// Answers like the collection would: the documents whose npub is asked for.
const given = (...documents: Stored[]) =>
  jest.spyOn(Account, "find").mockImplementation(((filter: {
    npub: { $in: string[] }
  }) => ({
    lean: async () => documents.filter(({ npub }) => filter.npub.$in.includes(npub)),
  })) as never)

const ask = async (...pubkeys: string[]) => {
  const result = await getNostrAccounts(pubkeys)
  if (result instanceof Error) throw result
  return result
}

const aliceWith = async (over: Record<string, unknown>) => {
  given(stored(ALICE_NPUB, over))
  const answer = (await ask(ALICE)).accounts[ALICE]
  if (!answer.known) throw new Error("expected a known account")
  return answer
}

describe("getNostrAccounts", () => {
  afterEach(() => jest.restoreAllMocks())

  it("says a key that no account holds is not known", async () => {
    given()
    expect((await ask(ALICE)).accounts).toStrictEqual({ [ALICE]: { known: false } })
  })

  it("describes an active account", async () => {
    const account = stored(ALICE_NPUB, { level: 2 })
    given(account)

    expect((await ask(ALICE)).accounts).toStrictEqual({
      [ALICE]: {
        known: true,
        account: account.id,
        status: "active",
        active: true,
        level: 2,
        createdAt: "2026-03-01T12:00:00.000Z",
        lockedAt: null,
      },
    })
  })

  it("finds the account by the npub form of the key, in one query", async () => {
    const find = given(stored(ALICE_NPUB), stored(BOB_NPUB))

    const { accounts } = await ask(ALICE, BOB)

    expect(accounts[ALICE].known).toBe(true)
    expect(accounts[BOB].known).toBe(true)
    expect(find).toHaveBeenCalledTimes(1)
    expect(find).toHaveBeenCalledWith(
      { npub: { $in: [ALICE_NPUB, BOB_NPUB], $type: "string" } },
      { _id: 1, id: 1, npub: 1, level: 1, statusHistory: 1, created_at: 1 },
    )
  })

  it("stamps the answer with the time before the read, not after it", async () => {
    const asked = at("2026-12-26T06:00:00.000Z")
    jest.useFakeTimers({ now: asked })
    try {
      // The read takes five seconds of the clock.
      jest.spyOn(Account, "find").mockImplementation((() => ({
        lean: async () => {
          jest.setSystemTime(asked.getTime() + 5000)
          return []
        },
      })) as never)

      const { asOf } = await ask(ALICE)

      expect(asOf).toBe("2026-12-26T06:00:00.000Z")
      expect(Date.now()).toBe(asked.getTime() + 5000)
    } finally {
      jest.useRealTimers()
    }
  })

  describe("a locked account", () => {
    it("is not active, and was locked when its only lock entry says", async () => {
      const answer = await aliceWith({
        statusHistory: [
          { status: "active", updatedAt: SIGNED_UP },
          { status: "locked", updatedAt: at("2026-06-01T08:30:00.000Z") },
        ],
      })

      expect(answer).toMatchObject({
        status: "locked",
        active: false,
        lockedAt: "2026-06-01T08:30:00.000Z",
      })
    })

    it("was locked at the first entry of the lock that holds now", async () => {
      const answer = await aliceWith({
        statusHistory: [
          { status: "active", updatedAt: SIGNED_UP },
          { status: "locked", updatedAt: at("2026-04-01T00:00:00.000Z") },
          { status: "active", updatedAt: at("2026-04-02T00:00:00.000Z") },
          { status: "locked", updatedAt: at("2026-06-01T08:30:00.000Z") },
          { status: "locked", updatedAt: at("2026-06-03T09:00:00.000Z") },
        ],
      })

      expect(answer.status).toBe("locked")
      expect(answer.lockedAt).toBe("2026-06-01T08:30:00.000Z")
    })

    it("was locked at its first entry when it has never been anything else", async () => {
      const answer = await aliceWith({
        statusHistory: [
          { status: "locked", updatedAt: at("2026-05-01T00:00:00.000Z") },
          { status: "locked", updatedAt: at("2026-05-02T00:00:00.000Z") },
        ],
      })

      expect(answer.lockedAt).toBe("2026-05-01T00:00:00.000Z")
    })

    it("has no lock time when the entry that began the lock has none", async () => {
      const answer = await aliceWith({
        statusHistory: [
          { status: "active", updatedAt: SIGNED_UP },
          { status: "locked" },
          { status: "locked", updatedAt: at("2026-06-03T09:00:00.000Z") },
        ],
      })

      expect(answer).toMatchObject({ status: "locked", active: false, lockedAt: null })
    })
  })

  it.each(["closed", "new", "pending"])(
    "says a %s account is not active and not locked",
    async (status) => {
      const answer = await aliceWith({
        statusHistory: [
          { status: "active", updatedAt: SIGNED_UP },
          { status: "locked", updatedAt: at("2026-04-01T00:00:00.000Z") },
          { status, updatedAt: at("2026-04-02T00:00:00.000Z") },
        ],
      })

      expect(answer).toMatchObject({ status, active: false, lockedAt: null })
    },
  )

  describe("a record with no readable status", () => {
    it.each([
      ["no status history", { statusHistory: undefined }],
      ["an empty status history", { statusHistory: [] }],
      ["a status history that is not a list", { statusHistory: "active" }],
      ["a last entry with no status", { statusHistory: [{ status: "active" }, {}] }],
      [
        "a last entry that is not an entry",
        { statusHistory: [{ status: "active" }, null] },
      ],
      ["a status this code does not know", { statusHistory: [{ status: "suspended" }] }],
    ])("is known, with status unknown and not active: %s", async (_name, over) => {
      const account = stored(ALICE_NPUB, over)
      given(account)

      expect((await ask(ALICE)).accounts[ALICE]).toStrictEqual({
        known: true,
        account: account.id,
        status: "unknown",
        active: false,
        level: 1,
        createdAt: "2026-03-01T12:00:00.000Z",
        lockedAt: null,
      })
    })

    it("does not change the answer for the other keys of the same request", async () => {
      given(stored(ALICE_NPUB, { statusHistory: [] }), stored(BOB_NPUB))

      const { accounts } = await ask(ALICE, BOB)

      expect(accounts[ALICE]).toMatchObject({ status: "unknown", active: false })
      expect(accounts[BOB]).toMatchObject({ status: "active", active: true })
    })
  })

  describe("the level", () => {
    it.each([0, 1, 2, 3])("is the stored level %d", async (level) => {
      expect((await aliceWith({ level })).level).toBe(level)
    })

    it.each([
      ["no level", undefined],
      ["a null level", null],
      ["a level that is not one of the four", 7],
      ["a level that is not a number", "2"],
    ])("reads as 0 for a record with %s", async (_name, level) => {
      expect((await aliceWith({ level })).level).toBe(0)
    })
  })

  describe("the creation date", () => {
    it("is the stored one", async () => {
      const created_at = at("2024-02-03T04:05:06.789Z")
      expect((await aliceWith({ created_at })).createdAt).toBe("2024-02-03T04:05:06.789Z")
    })

    it("comes from the id when none is stored", async () => {
      const answer = await aliceWith({
        _id: Types.ObjectId.createFromTime(SIGNED_UP.getTime() / 1000),
        created_at: undefined,
      })
      expect(answer.createdAt).toBe("2026-03-01T12:00:00.000Z")
    })

    it("comes from the id when the stored one is not a date", async () => {
      const answer = await aliceWith({
        _id: Types.ObjectId.createFromTime(SIGNED_UP.getTime() / 1000),
        created_at: new Date("not a date"),
      })
      expect(answer.createdAt).toBe("2026-03-01T12:00:00.000Z")
    })
  })

  describe("the keys asked", () => {
    it("counts a key given more than once as one", async () => {
      const find = given(stored(ALICE_NPUB))

      const { accounts } = await ask(ALICE, BOB, ALICE, BOB, ALICE)

      expect(Object.keys(accounts)).toStrictEqual([ALICE, BOB])
      expect(find).toHaveBeenCalledWith(
        { npub: { $in: [ALICE_NPUB, BOB_NPUB], $type: "string" } },
        expect.anything(),
      )
    })

    it("answers for every one of 100 keys exactly once", async () => {
      const pubkeys = Array.from({ length: 100 }, () => randomBytes(32).toString("hex"))
      const held = pubkeys.filter((_, i) => i % 3 === 0)
      given(...held.map((pubkey) => stored(nip19.npubEncode(pubkey))))

      const { accounts } = await ask(...pubkeys)

      expect(Object.keys(accounts).sort()).toStrictEqual([...pubkeys].sort())
      for (const pubkey of pubkeys) {
        expect(accounts[pubkey].known).toBe(held.includes(pubkey))
      }
    })

    it.each([
      ["an uppercase key", [ALICE.toUpperCase()]],
      ["a short key", [ALICE.slice(0, 63)]],
      ["a long key", [`${ALICE}0`]],
      ["a key with a character that is not hex", [`${ALICE.slice(0, 63)}g`]],
      ["a key followed by a line break", [`${ALICE}\n`]],
      ["a key in its npub form", [ALICE_NPUB]],
      ["an entry that is not a string", [42]],
      ["one bad key among good ones", [ALICE, BOB.toUpperCase()]],
      ["no keys", []],
      ["101 keys", Array(101).fill(ALICE)],
      ["something that is not a list", ALICE],
    ])("refuses %s before any database call", async (_name, pubkeys) => {
      const find = given(stored(ALICE_NPUB))

      const result = await getNostrAccounts(pubkeys)

      expect(result).toBeInstanceOf(ValidationError)
      expect(find).not.toHaveBeenCalled()
    })

    it("does not repeat a refused key in the error", async () => {
      const result = await getNostrAccounts([ALICE.toUpperCase()])
      expect((result as Error).message).not.toContain(ALICE.toUpperCase())
    })
  })

  describe("a fault", () => {
    it("comes back as an error, not as an answer, when the read fails", async () => {
      jest.spyOn(Account, "find").mockImplementation((() => ({
        lean: async () => {
          throw new Error("connection 3 to 10.0.0.5:27017 closed")
        },
      })) as never)

      await expect(getNostrAccounts([ALICE])).resolves.toBeInstanceOf(Error)
    })
  })

  describe("a record with no uuid to answer with", () => {
    it("is not known for its own key, and the other keys are answered", async () => {
      const logged = jest.spyOn(baseLogger, "error").mockImplementation(() => undefined)
      const bob = stored(BOB_NPUB)
      given(stored(ALICE_NPUB, { id: undefined }), bob)

      const { accounts } = await ask(ALICE, BOB)

      expect(accounts[ALICE]).toStrictEqual({ known: false })
      expect(accounts[BOB]).toMatchObject({
        known: true,
        account: bob.id,
        status: "active",
        active: true,
      })
      expect(logged).toHaveBeenCalledTimes(1)
    })
  })
})
