/**
 * The read behind POST /nostr/accounts, against the real Mongo: one query for
 * a list of npubs, which a mocked model can neither run nor plan.
 *
 *  - `listStandingByNpubs` finds the accounts that hold the npubs asked for,
 *    and only those, and gives each record as stored.
 *  - the query reaches the unique index on `npub` instead of scanning the
 *    collection. That index is partial on `{ npub: { $type: "string" } }`, so
 *    the query has to restate the predicate beside its `$in`, as `findByNpub`
 *    does beside its `$eq` (see npub.spec.ts).
 *  - `getNostrAccounts` answers from those records for every key asked.
 */
import { randomBytes, randomUUID } from "crypto"

import mongoose from "mongoose"
import { nip19 } from "nostr-tools"

import { getNostrAccounts } from "@app/accounts/nostr-accounts"
import { checkedToNpub } from "@domain/nostr"
import { AccountsRepository } from "@services/mongoose"
import { Account as AccountModel } from "@services/mongoose/schema"
import { toObjectId } from "@services/mongoose/utils"

// A key nobody else in this database holds, in the hex form the endpoint is
// asked with and in the npub form an account stores.
const newKey = (): { pubkey: string; npub: Npub } => {
  const pubkey = randomBytes(32).toString("hex")
  const npub = checkedToNpub(nip19.npubEncode(pubkey))
  if (npub instanceof Error) throw npub
  return { pubkey, npub }
}

// Read back after it is written, so the account is as the database holds it.
const newAccount = async (npub?: Npub): Promise<Account> => {
  const created = await AccountsRepository().persistNew(randomUUID() as UserId)
  if (created instanceof Error) throw created

  if (npub !== undefined) {
    const claimed = await AccountsRepository().claimNpub(created.id, npub)
    if (claimed instanceof Error) throw claimed
  }

  const account = await AccountsRepository().findById(created.id)
  if (account instanceof Error) throw account
  return account
}

const setStatus = async (accountId: AccountId, status: AccountStatus) => {
  const result = await AccountsRepository().appendStatus({ accountId, status })
  if (result instanceof Error) throw result
  const entry = result.statusHistory[result.statusHistory.length - 1]
  if (!entry.updatedAt) throw new Error("the new status entry has no time")
  return new Date(entry.updatedAt)
}

// Straight to the collection: these are shapes that old records have and that
// the model would not write.
const store = async (accountId: AccountId, update: Record<string, unknown>) => {
  await AccountModel.collection.updateOne(
    { _id: toObjectId<AccountId>(accountId) },
    update,
  )
}

const list = async (npubs: Npub[]) => {
  const records = await AccountsRepository().listStandingByNpubs(npubs)
  if (records instanceof Error) throw records
  return records
}

const ask = async (pubkeys: string[]) => {
  const answer = await getNostrAccounts(pubkeys)
  if (answer instanceof Error) throw answer
  return answer.accounts
}

// The filter and options the repository handed mongo, not ones restated here.
// Mongoose's debug hook is what reports them.
const captureFind = async (
  run: () => Promise<unknown>,
): Promise<{ filter: Record<string, unknown>; options: Record<string, unknown> }> => {
  const sent: { filter: Record<string, unknown>; options: Record<string, unknown> }[] = []
  mongoose.set(
    "debug",
    (collectionName: string, methodName: string, ...args: unknown[]) => {
      if (
        collectionName === AccountModel.collection.collectionName &&
        methodName === "find"
      ) {
        sent.push({
          filter: args[0] as Record<string, unknown>,
          options: (args[1] ?? {}) as Record<string, unknown>,
        })
      }
    },
  )
  try {
    await run()
  } finally {
    mongoose.set("debug", false)
  }
  if (sent.length !== 1) {
    throw new Error(`expected exactly one find, saw ${sent.length}`)
  }
  return sent[0]
}

// Every stage of a plan, wherever the server nests it: the shape of `explain`
// differs between server versions and query engines.
const stagesOf = (plan: unknown): Record<string, unknown>[] => {
  if (Array.isArray(plan)) return plan.flatMap(stagesOf)
  if (plan === null || typeof plan !== "object") return []
  const stage = plan as Record<string, unknown>
  return [stage, ...Object.values(stage).flatMap(stagesOf)]
}

describe("listStandingByNpubs", () => {
  it("finds the accounts that hold the npubs asked for, and only those", async () => {
    const [first, second, unheld, notAsked] = [newKey(), newKey(), newKey(), newKey()]
    const a = await newAccount(first.npub)
    const b = await newAccount(second.npub)
    await newAccount(notAsked.npub)
    await newAccount()

    const records = await list([first.npub, unheld.npub, second.npub])

    expect(records).toHaveLength(2)
    expect(records.find(({ npub }) => npub === first.npub)).toStrictEqual({
      npub: first.npub,
      uuid: a.uuid,
      createdAt: a.createdAt,
      level: a.level,
      statusHistory: expect.any(Array),
    })
    expect(records.find(({ npub }) => npub === second.npub)?.uuid).toBe(b.uuid)
  })

  it("gives the history as stored, with the time of each entry", async () => {
    const { npub } = newKey()
    const account = await newAccount(npub)
    const lockedAt = await setStatus(account.id, "locked")

    const [record] = await list([npub])

    const last = record.statusHistory[record.statusHistory.length - 1]
    expect(last.status).toBe("locked")
    expect(last.updatedAt).toStrictEqual(lockedAt)
  })

  it("gives a record that has no level, history or date, with what it has", async () => {
    const { npub } = newKey()
    const account = await newAccount(npub)
    await store(account.id, { $unset: { level: "", statusHistory: "", created_at: "" } })

    const [record] = await list([npub])

    expect(record.uuid).toBe(account.uuid)
    expect(record.level).toBeUndefined()
    expect(record.statusHistory).toStrictEqual([])
    expect(record.createdAt).toStrictEqual(
      toObjectId<AccountId>(account.id).getTimestamp(),
    )
  })

  it("leaves out a record that has no uuid, and still gives the others", async () => {
    const [nameless, whole] = [newKey(), newKey()]
    const a = await newAccount(nameless.npub)
    const b = await newAccount(whole.npub)
    await store(a.id, { $unset: { id: "" } })

    const records = await list([nameless.npub, whole.npub])

    expect(records.map(({ npub, uuid }) => ({ npub, uuid }))).toStrictEqual([
      { npub: whole.npub, uuid: b.uuid },
    ])
  })

  it("asks for six fields and no more", async () => {
    const { npub } = newKey()
    await newAccount(npub)

    const { options } = await captureFind(() => list([npub]))

    expect(options.projection).toStrictEqual({
      _id: 1,
      id: 1,
      npub: 1,
      level: 1,
      statusHistory: 1,
      created_at: 1,
    })
  })

  it("uses the npub index rather than scanning the collection", async () => {
    // A list as long as the endpoint allows, with one key that is held. The
    // plan is taken from the filter the repository sent: restating the filter
    // here would pass whatever `listStandingByNpubs` does.
    const held = newKey()
    await newAccount(held.npub)
    const npubs = [held.npub, ...Array.from({ length: 99 }, () => newKey().npub)]

    const { filter } = await captureFind(() => list(npubs))

    const plan = (await AccountModel.collection
      .find(filter)
      .explain("queryPlanner")) as unknown as {
      queryPlanner: { winningPlan: unknown }
    }

    const winningPlan = JSON.stringify(plan.queryPlanner.winningPlan)
    expect(winningPlan).toContain("IXSCAN")
    expect(winningPlan).not.toContain("COLLSCAN")

    // And it reads only the entries of the npubs asked for: the scan has one
    // interval for each of them, not one range over every npub in the index.
    const intervals = stagesOf(plan.queryPlanner.winningPlan)
      .filter(({ stage }) => stage === "IXSCAN")
      .flatMap(
        ({ indexBounds }) => (indexBounds as { npub?: string[] } | undefined)?.npub ?? [],
      )

    expect(intervals).toHaveLength(npubs.length)
    for (const npub of npubs) {
      expect(intervals.filter((interval) => interval.includes(npub))).toHaveLength(1)
    }
  })
})

describe("getNostrAccounts", () => {
  it("answers for every key asked: held, not held, and given twice", async () => {
    const [held, unheld] = [newKey(), newKey()]
    const account = await newAccount(held.npub)

    const accounts = await ask([held.pubkey, unheld.pubkey, held.pubkey])

    expect(Object.keys(accounts).sort()).toStrictEqual(
      [held.pubkey, unheld.pubkey].sort(),
    )
    expect(accounts[unheld.pubkey]).toStrictEqual({ known: false })
    expect(accounts[held.pubkey]).toStrictEqual({
      known: true,
      account: account.uuid,
      status: "active",
      active: true,
      // persistNew stores no level, and a record with no level reads as 0.
      level: 0,
      createdAt: account.createdAt.toISOString(),
      lockedAt: null,
    })
  })

  it("gives the stored level of an account that has one", async () => {
    const { pubkey, npub } = newKey()
    const account = await newAccount(npub)
    await store(account.id, { $set: { level: 2 } })

    expect((await ask([pubkey]))[pubkey]).toMatchObject({ known: true, level: 2 })
  })

  it("says since when a locked account is locked, and forgets it once unlocked", async () => {
    const { pubkey, npub } = newKey()
    const account = await newAccount(npub)

    await setStatus(account.id, "locked")
    await setStatus(account.id, "active")
    const lockedAt = await setStatus(account.id, "locked")
    await setStatus(account.id, "locked")

    expect((await ask([pubkey]))[pubkey]).toMatchObject({
      status: "locked",
      active: false,
      lockedAt: lockedAt.toISOString(),
    })

    await setStatus(account.id, "active")

    expect((await ask([pubkey]))[pubkey]).toMatchObject({
      status: "active",
      active: true,
      lockedAt: null,
    })
  })

  it("says unknown, and not active, for a record with an empty history", async () => {
    const [empty, whole] = [newKey(), newKey()]
    const account = await newAccount(empty.npub)
    await newAccount(whole.npub)
    await store(account.id, { $set: { statusHistory: [] } })

    const accounts = await ask([empty.pubkey, whole.pubkey])

    expect(accounts[empty.pubkey]).toMatchObject({
      known: true,
      account: account.uuid,
      status: "unknown",
      active: false,
      lockedAt: null,
    })
    expect(accounts[whole.pubkey]).toMatchObject({ status: "active", active: true })
  })

  it("stops answering for a key once the account gives it up", async () => {
    const { pubkey, npub } = newKey()
    const account = await newAccount(npub)
    expect((await ask([pubkey]))[pubkey].known).toBe(true)

    const released = await AccountsRepository().unsetNpub(account.id)
    if (released instanceof Error) throw released

    expect((await ask([pubkey]))[pubkey]).toStrictEqual({ known: false })
  })
})
