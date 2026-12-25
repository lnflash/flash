/**
 * The queries behind the edge guard's address list, against the real Mongo.
 */
import { randomUUID } from "crypto"

import { getEdgeAddresses } from "@app/accounts/edge-addresses"
import { AUTO_LOCK_COMMENT_PREFIX } from "@app/accounts/record-abuse-strike"
import { AccountsRepository } from "@services/mongoose"
import { AccountsIpsRepository } from "@services/mongoose/accounts-ips"
import { Account as AccountModel } from "@services/mongoose/schema"

const DAY = 24 * 3600 * 1000
const octet = () => 1 + Math.floor(Math.random() * 250)
const randomIp = () => `198.51.${octet()}.${octet()}` as IpAddress

const accountAt = async (ip: IpAddress, createdAt = new Date()) => {
  const account = await AccountsRepository().persistNew(randomUUID() as UserId)
  if (account instanceof Error) throw account
  await AccountModel.updateOne({ _id: account.id }, { $set: { created_at: createdAt } })
  const saved = await AccountsIpsRepository().update({ accountId: account.id, ip })
  if (saved instanceof Error) throw saved
  await setStatus(account.id, "active")
  return account.id
}

const setStatus = async (accountId: AccountId, status: string, comment?: string) => {
  const result = await AccountsRepository().appendStatus({
    accountId,
    status: status as AccountStatus,
    comment,
  })
  if (result instanceof Error) throw result
}

const read = async (ask: IpAddress[] = []) => {
  const result = await getEdgeAddresses(ask)
  if (result instanceof Error) throw result
  return { locked: result.locked.map(({ ip }) => ip), customers: result.customers }
}

describe("getEdgeAddresses", () => {
  it("lists an automatically locked account's address until it is unlocked", async () => {
    const [ip, sharedIp] = [randomIp(), randomIp()]
    const mallory = await accountAt(ip)
    const neighbour = await accountAt(sharedIp)
    await accountAt(sharedIp, new Date(Date.now() - 90 * DAY))
    expect((await read()).locked).not.toContain(ip)

    await setStatus(mallory, "locked", `${AUTO_LOCK_COMMENT_PREFIX} internal-target`)
    await setStatus(neighbour, "locked", `${AUTO_LOCK_COMMENT_PREFIX} internal-target`)

    const after = await read([ip, sharedIp])
    expect(after.locked).toContain(ip)
    expect(after.locked).not.toContain(sharedIp)
    expect(after.customers).toStrictEqual([sharedIp])

    await setStatus(mallory, "active", "reviewed")
    expect((await read()).locked).not.toContain(ip)
  })

  it("leaves out an account that was locked by hand", async () => {
    const ip = randomIp()
    await setStatus(await accountAt(ip), "locked", "chargebacks")
    expect((await read()).locked).not.toContain(ip)
  })
})
