type Npub = `npub1${string}`

// A Nostr public key as 64 lowercase hex characters, the form relays and events
// carry. An `Npub` is the same key in bech32.
type NostrPubkey = string & { readonly brand: unique symbol }

type AccountAlreadyHasNpubError = import("./errors").AccountAlreadyHasNpubError
