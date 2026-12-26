import { nip19 } from "nostr-tools"

import { ValidationError } from "@domain/shared"

// How many public keys one lookup may ask about.
export const MAX_NOSTR_PUBKEYS_PER_LOOKUP = 100

const NostrPubkeyRegex = /^[0-9a-f]{64}$/

export const checkedToNostrPubkey = (pubkey: unknown): NostrPubkey | ValidationError => {
  if (typeof pubkey !== "string" || !NostrPubkeyRegex.test(pubkey)) {
    return new ValidationError("a public key must be 64 lowercase hex characters")
  }
  return pubkey as NostrPubkey
}

/**
 * The public keys of one lookup: a list of 1 to MAX_NOSTR_PUBKEYS_PER_LOOKUP
 * entries, each of them a valid key. A key given more than once comes back
 * once.
 */
export const checkedToNostrPubkeys = (
  pubkeys: unknown,
): NostrPubkey[] | ValidationError => {
  if (!Array.isArray(pubkeys)) return new ValidationError("pubkeys must be a list")
  if (pubkeys.length === 0 || pubkeys.length > MAX_NOSTR_PUBKEYS_PER_LOOKUP) {
    return new ValidationError(
      `pubkeys must hold 1 to ${MAX_NOSTR_PUBKEYS_PER_LOOKUP} entries`,
    )
  }

  const checked = new Set<NostrPubkey>()
  for (const pubkey of pubkeys) {
    const result = checkedToNostrPubkey(pubkey)
    if (result instanceof Error) return result
    checked.add(result)
  }
  return [...checked]
}

// The same key in the bech32 form an account stores. `npubEncode` encodes hex
// of any length and case, so this takes a checked key only.
export const npubFromNostrPubkey = (pubkey: NostrPubkey): Npub => nip19.npubEncode(pubkey)
