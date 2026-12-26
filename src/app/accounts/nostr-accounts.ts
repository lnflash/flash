import { accountStanding } from "@domain/accounts"
import { checkedToNostrPubkeys, npubFromNostrPubkey } from "@domain/nostr/pubkey"

import { AccountsRepository } from "@services/mongoose"

export type NostrAccount =
  | { known: false }
  | {
      known: true
      account: AccountUuid
      status: AccountStatus | "unknown"
      active: boolean
      level: AccountLevel
      createdAt: string
      lockedAt: string | null
    }

export type NostrAccounts = {
  asOf: string
  accounts: Record<string, NostrAccount>
}

/**
 * What the group chat server asks us, for a list of Nostr public keys in hex:
 * which account holds each key now, and where that account stands.
 *
 *   known      an account holds this key now
 *   account    the account's uuid
 *   status     its current status, or "unknown" when the record has none
 *   active     true only when the status is exactly "active"
 *   level      0 to 3; a record with no level reads as 0
 *   createdAt  when the account was created
 *   lockedAt   when the lock that holds now began; null when the account is
 *              not locked, and also when the record holds no time for that
 *              lock. `status` says whether it is locked, not `lockedAt`
 *
 * Every key asked is in the answer exactly once, and a key given twice counts
 * once. `asOf` is taken before the read, so the answer is never older than it
 * says. It only reads.
 *
 * A record with no uuid cannot be named in the answer. The read leaves it out
 * and logs it, so its key is answered `known: false` and the other keys of the
 * request are answered as usual.
 */
export const getNostrAccounts = async (
  pubkeys: unknown,
): Promise<NostrAccounts | ApplicationError> => {
  const asked = checkedToNostrPubkeys(pubkeys)
  if (asked instanceof Error) return asked

  // An account stores its key as an npub, so that is what the read asks for.
  const pubkeyOf = new Map(asked.map((pubkey) => [npubFromNostrPubkey(pubkey), pubkey]))

  const asOf = new Date()
  const records = await AccountsRepository().listStandingByNpubs([...pubkeyOf.keys()])
  if (records instanceof Error) return records

  const accounts: Record<string, NostrAccount> = {}
  for (const pubkey of asked) accounts[pubkey] = { known: false }

  for (const record of records) {
    const pubkey = pubkeyOf.get(record.npub)
    if (pubkey === undefined) continue

    const { status, active, level, lockedAt } = accountStanding(record)
    accounts[pubkey] = {
      known: true,
      account: record.uuid,
      status,
      active,
      level,
      createdAt: record.createdAt.toISOString(),
      lockedAt: lockedAt ? lockedAt.toISOString() : null,
    }
  }

  return { asOf: asOf.toISOString(), accounts }
}
