import { checkedToNpub } from "@domain/nostr"
import {
  checkedToNostrPubkey,
  checkedToNostrPubkeys,
  MAX_NOSTR_PUBKEYS_PER_LOOKUP,
  npubFromNostrPubkey,
} from "@domain/nostr/pubkey"
import { ValidationError } from "@domain/shared"

// The two example keys of NIP-19, in both forms.
const ALICE = "3bf0c63fcb93463407af97a5e5ee64fa883d107ef9e558472c4eb9aaaefa459d"
const ALICE_NPUB = "npub180cvv07tjdrrgpa0j7j7tmnyl2yr6yr7l8j4s3evf6u64th6gkwsyjh6w6"
const BOB = "7e7e9c42a91bfef19fa929e5fda1b72e0ebc1a4c1141673e2794234d86addf4e"
const BOB_NPUB = "npub10elfcs4fr0l0r8af98jlmgdh9c8tcxjvz9qkw038js35mp4dma8qzvjptg"

describe("checkedToNostrPubkey", () => {
  it("accepts 64 lowercase hex characters", () => {
    expect(checkedToNostrPubkey(ALICE)).toBe(ALICE)
    expect(checkedToNostrPubkey("0".repeat(64))).toBe("0".repeat(64))
  })

  it.each([
    ["uppercase", ALICE.toUpperCase()],
    ["mixed case", `${ALICE.slice(0, 63)}D`],
    ["63 characters", ALICE.slice(0, 63)],
    ["65 characters", `${ALICE}0`],
    ["a character that is not hex", `${ALICE.slice(0, 63)}g`],
    ["a line break at the end", `${ALICE}\n`],
    ["a space at the start", ` ${ALICE.slice(1)}`],
    ["the npub form", ALICE_NPUB],
    ["an empty string", ""],
    ["a number", 42],
    ["null", null],
    ["nothing", undefined],
    ["a list holding a key", [ALICE]],
  ])("refuses %s", (_name, value) => {
    expect(checkedToNostrPubkey(value)).toBeInstanceOf(ValidationError)
  })

  it("does not repeat the refused value in its error", () => {
    const result = checkedToNostrPubkey(ALICE.toUpperCase())
    expect((result as Error).message).not.toContain(ALICE.toUpperCase())
  })
})

describe("checkedToNostrPubkeys", () => {
  it("accepts 1 to 100 keys", () => {
    const hundred = Array.from({ length: MAX_NOSTR_PUBKEYS_PER_LOOKUP }, (_, i) =>
      i.toString(16).padStart(64, "0"),
    )

    expect(MAX_NOSTR_PUBKEYS_PER_LOOKUP).toBe(100)
    expect(checkedToNostrPubkeys([ALICE])).toStrictEqual([ALICE])
    expect(checkedToNostrPubkeys(hundred)).toStrictEqual(hundred)
  })

  it("gives a key that is there more than once only once, in the order asked", () => {
    expect(checkedToNostrPubkeys([BOB, ALICE, BOB, BOB, ALICE])).toStrictEqual([
      BOB,
      ALICE,
    ])
  })

  it.each([
    ["an empty list", []],
    ["101 entries", Array(101).fill(ALICE)],
    ["101 entries of two keys", Array(101).fill(ALICE).fill(BOB, 50)],
    ["a key that is not in a list", ALICE],
    ["an object", { 0: ALICE, length: 1 }],
    ["null", null],
    ["nothing", undefined],
    ["a list with one bad key", [ALICE, BOB.toUpperCase()]],
    ["a list with an entry that is not a string", [ALICE, 7]],
    ["a list in a list", [[ALICE]]],
  ])("refuses %s", (_name, value) => {
    expect(checkedToNostrPubkeys(value)).toBeInstanceOf(ValidationError)
  })
})

describe("npubFromNostrPubkey", () => {
  it.each([
    [ALICE, ALICE_NPUB],
    [BOB, BOB_NPUB],
  ])("gives the npub form of %s", (pubkey, npub) => {
    expect(npubFromNostrPubkey(pubkey as NostrPubkey)).toBe(npub)
  })

  it("gives an npub that the account side accepts as one", () => {
    const npub = npubFromNostrPubkey(ALICE as NostrPubkey)
    expect(checkedToNpub(npub)).toBe(npub)
  })
})
