import { isIPv4 } from "net"

import { MS_PER_DAY } from "@config"

import { isAccessEnded } from "@domain/accounts/primitives"
import { isPrivateIp } from "@domain/accounts-ips"

import { AccountsRepository } from "@services/mongoose"
import { AccountsIpsRepository } from "@services/mongoose/accounts-ips"

import { AUTO_LOCK_COMMENT_PREFIX } from "./record-abuse-strike"

// How long a locked account's addresses stay on the list, and so stay blocked.
export const LOCKED_ADDRESS_DAYS = 30

// An account older than this may be a customer who tripped a rule or was taken
// over. Its addresses are somebody's home or phone, so a person decides on those.
export const NEW_ACCOUNT_DAYS = 30

// An attacker signs up in a minute, so an account this young does not make its
// address one that customers use.
export const CUSTOMER_AGE_DAYS = 7

export type EdgeAddresses = {
  locked: { ip: IpAddress; lockedAt: string }[]
  customers: IpAddress[]
}

/**
 * What the edge guard (lnflash/deployments, tf-modules/edge/guard) asks us:
 *
 *   locked     addresses used in its last day by a new account that then got
 *              locked automatically, and by no other account that is open.
 *              Unlocking the account takes them off the list.
 *   customers  which of `ask` an open account of a week or older has used.
 *
 * It holds addresses only, never which account used them.
 */
export const getEdgeAddresses = async (
  ask: IpAddress[],
): Promise<EdgeAddresses | ApplicationError> => {
  const now = Date.now()
  const accountsIps = AccountsIpsRepository()

  const accounts = await AccountsRepository().listLockedSince({
    since: new Date(now - LOCKED_ADDRESS_DAYS * MS_PER_DAY),
    commentPrefix: AUTO_LOCK_COMMENT_PREFIX,
  })
  if (accounts instanceof Error) return accounts

  const lockTimes = new Map<AccountId, number>()
  for (const account of accounts) {
    const lockedAt = autoLockedAt(account)
    if (lockedAt === undefined) continue
    if (lockedAt < now - LOCKED_ADDRESS_DAYS * MS_PER_DAY) continue
    if (lockedAt - account.createdAt.getTime() > NEW_ACCOUNT_DAYS * MS_PER_DAY) continue
    lockTimes.set(account.id, lockedAt)
  }

  const used = await accountsIps.listByAccountIds([...lockTimes.keys()])
  if (used instanceof Error) return used

  const candidates = new Map<IpAddress, number>()
  for (const { accountId, ip, lastConnection } of used) {
    const lockedAt = lockTimes.get(accountId)
    if (lockedAt === undefined || !isPublicIpv4(ip)) continue
    if (!lastConnection || lastConnection.getTime() < lockedAt - MS_PER_DAY) continue
    candidates.set(ip, Math.max(lockedAt, candidates.get(ip) ?? 0))
  }

  const asked = ask.filter(isPublicIpv4)
  const uses = await accountsIps.listByIps([...new Set([...candidates.keys(), ...asked])])
  if (uses instanceof Error) return uses

  const users = await AccountsRepository().listByIds([
    ...new Set(uses.map(({ accountId }) => accountId)),
  ])
  if (users instanceof Error) return users

  const open = new Map(
    users
      .filter((account) => !isAccessEnded(account))
      .map((account) => [account.id, account.createdAt.getTime()]),
  )
  const anyone = new Set<IpAddress>()
  const customers = new Set<IpAddress>()
  for (const { accountId, ip } of uses) {
    const createdAt = open.get(accountId)
    if (createdAt === undefined) continue
    anyone.add(ip)
    if (createdAt <= now - CUSTOMER_AGE_DAYS * MS_PER_DAY) customers.add(ip)
  }

  return {
    locked: [...candidates]
      .filter(([ip]) => !anyone.has(ip))
      .map(([ip, lockedAt]) => ({ ip, lockedAt: new Date(lockedAt).toISOString() })),
    customers: asked.filter((ip) => customers.has(ip)),
  }
}

const isPublicIpv4 = (ip: IpAddress): boolean => isIPv4(ip) && !isPrivateIp(ip)

// The automatic lock that still holds. One from before an unlock does not count:
// a person has looked at the account since.
const autoLockedAt = ({ statusHistory }: Account): number | undefined => {
  for (const entry of [...statusHistory].reverse()) {
    if (entry.status !== "locked") return undefined
    if (entry.comment?.startsWith(AUTO_LOCK_COMMENT_PREFIX) && entry.updatedAt) {
      return new Date(entry.updatedAt).getTime()
    }
  }
  return undefined
}
