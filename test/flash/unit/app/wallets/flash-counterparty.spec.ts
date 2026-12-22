// flashCounterpartyUsername: the server-side proof behind "sent to @x" /
// "received from @x". Every fixture below follows the shape of real IBEX
// replies (../proof/real-existing.json, sanitized): list rows carry no hash,
// the debit's detail carries it in payment.hash, the credit's in invoice.hash.

jest.mock("@services/ibex/client", () => ({
  __esModule: true,
  default: { getTransactionDetails: jest.fn(), getAccountTransactions: jest.fn() },
}))
jest.mock("@services/cache", () => ({ RedisCacheService: jest.fn() }))
jest.mock("@services/mongoose", () => ({
  AccountsRepository: jest.fn(),
  WalletsRepository: jest.fn(),
}))
jest.mock("@services/mongoose/internal-transfer-invoices", () => ({
  listInternalTransferInvoices: jest.fn(),
}))
jest.mock("@services/mongoose/verified-flash-transfers", () => ({
  findVerifiedFlashTransfer: jest.fn(),
  recordVerifiedFlashTransfer: jest.fn(),
}))

import {
  FlashCounterpartyDeps,
  MAX_CONCURRENT_PROVIDER_CALLS,
  MAX_PROVIDER_CALLS_PER_REQUEST,
  PAIR_WINDOW_MS,
  getFlashCounterpartyUsername,
} from "@app/wallets/flash-counterparty"
import { toWalletTransactions } from "@app/wallets/get-transactions-for-wallet"
import { AccountStatus } from "@domain/accounts"
import { GResponse200 } from "ibex-client"

const HASH = "7f297b580a9370368b68bef978337e526661efe236eb8ad5a5e5c665a2ad73da"
const OTHER_HASH = "402a1d7ac438cedeff9ce8e4cc29f117c2f8bfa21051ae999c316ddc5a5c7259"

const ALICE = "alice-account" as AccountId
const BOB = "bob-account" as AccountId
const MALLORY = "mallory-account" as AccountId
const ALICE_USD = "alice-usd-wallet"
const BOB_USD = "bob-usd-wallet"
const MALLORY_USD = "mallory-usd-wallet"
const DEALER_USD = "dealer-usd-wallet"

const SEND_ID = "send-trx-1"
const RECEIVE_ID = "receive-trx-1"
const SENT_AT = "2026-11-02T14:59:32.930083Z"
const RECEIVED_AT = "2026-11-02T14:59:33.214069Z"
const USD_CURRENCY_ID = 3
const BTC_CURRENCY_ID = 1
// Sanitized, BOLT11-shaped; IBEX reports the same string on both legs.
const BOLT11 = "lnbc11900n1pjsanitizedfixtureinvoicestring"
const OTHER_BOLT11 = "lnbc11900n1pjsanitizedfixtureotherinvoice"

// --- real-shaped IBEX replies -------------------------------------------------

const listRow = ({
  id,
  accountId,
  typeId,
  createdAt,
}: {
  id: string
  accountId: string
  typeId: number
  createdAt: string
}) => ({
  accountId,
  amount: 1.25,
  createdAt,
  currencyId: USD_CURRENCY_ID,
  exchangeRateCurrencySats: 1050.5,
  id,
  networkFee: 0,
  onChainSendFee: 0,
  settledAt: createdAt,
  status: "SETTLED",
  transactionTypeId: typeId,
})

const sendDetails = ({
  id = SEND_ID,
  accountId = ALICE_USD,
  hash = HASH,
  statusId = 2,
  bolt11 = BOLT11 as unknown,
}: {
  id?: string
  accountId?: string
  hash?: string
  statusId?: number
  bolt11?: unknown
} = {}) => ({
  ...listRow({ id, accountId, typeId: 2, createdAt: SENT_AT }),
  account: { id: accountId, name: "Flash" },
  currency: { id: USD_CURRENCY_ID, name: "USD" },
  transactionType: { id: 2, name: "SEND" },
  invoice: null,
  payment: {
    amountMsat: 1190000,
    bolt11,
    creationDateUtc: SENT_AT,
    failureId: statusId === 3 ? 1 : 0,
    feeMsat: 0,
    hash,
    memo: "flash-to-flash",
    paidMsat: 1190000,
    preImage: "sanitized",
    settleDateUtc: statusId === 2 ? SENT_AT : null,
    status: {
      id: statusId,
      name: { 1: "IN_FLIGHT", 2: "SUCCEEDED", 3: "FAILED" }[statusId],
    },
    statusId,
  },
})

const receiveDetails = ({
  id = RECEIVE_ID,
  accountId = BOB_USD,
  hash = HASH,
  stateId = 1,
  bolt11 = BOLT11 as unknown,
}: {
  id?: string
  accountId?: string
  hash?: string
  stateId?: number
  bolt11?: unknown
} = {}) => ({
  ...listRow({ id, accountId, typeId: 1, createdAt: RECEIVED_AT }),
  account: { id: accountId, name: "Flash" },
  currency: { id: USD_CURRENCY_ID, name: "USD" },
  transactionType: { id: 1, name: "RECEIVE" },
  payment: null,
  invoice: {
    amountMsat: 1190000,
    bolt11,
    creationDateUtc: SENT_AT,
    expiryDateUtc: SENT_AT,
    hash,
    memo: "flash-to-flash",
    preImage: "sanitized",
    receiveMsat: 1190000,
    settleDateUtc: stateId === 1 ? RECEIVED_AT : null,
    state: { id: stateId, name: { 0: "OPEN", 1: "SETTLED", 2: "CANCELED" }[stateId] },
    stateId,
  },
})

const lookupFrom = (row: ReturnType<typeof listRow>): FlashCounterpartyLookup => {
  const [trx] = toWalletTransactions([row] as unknown as GResponse200)
  const via = trx.settlementVia
  if (via.type !== "lightning" || !via.flashCounterpartyLookup)
    throw new Error("no lookup on row")
  return via.flashCounterpartyLookup
}

const aliceSendLookup = () =>
  lookupFrom(
    listRow({ id: SEND_ID, accountId: ALICE_USD, typeId: 2, createdAt: SENT_AT }),
  )
const bobReceiveLookup = () =>
  lookupFrom(
    listRow({ id: RECEIVE_ID, accountId: BOB_USD, typeId: 1, createdAt: RECEIVED_AT }),
  )

// --- a small world of Flash records ---------------------------------------------

type Marker = {
  paymentHash: string
  senderWalletId?: string
  recipientWalletId?: string
  origin: "intraledger" | "cutover" | "ln-send" | "lnurl-send" | "split"
}

const intraledgerMarker: Marker = {
  paymentHash: HASH,
  senderWalletId: ALICE_USD,
  recipientWalletId: BOB_USD,
  origin: "intraledger",
}

const account = (id: AccountId, username: string, extra: Partial<Account> = {}) =>
  ({
    id,
    username,
    role: "user",
    contactEnabled: true,
    status: AccountStatus.Active,
    ...extra,
  }) as unknown as Account

const world = () => {
  const details = new Map<string, unknown>([
    [SEND_ID, sendDetails()],
    [RECEIVE_ID, receiveDetails()],
  ])
  const lists = new Map<string, unknown>([
    [
      ALICE_USD,
      [
        listRow({
          id: "alice-older",
          accountId: ALICE_USD,
          typeId: 1,
          createdAt: SENT_AT,
        }),
        listRow({ id: SEND_ID, accountId: ALICE_USD, typeId: 2, createdAt: SENT_AT }),
      ],
    ],
  ])
  const wallets = new Map<string, AccountId>([
    [ALICE_USD, ALICE],
    [BOB_USD, BOB],
    [MALLORY_USD, MALLORY],
    [DEALER_USD, "dealer-account" as AccountId],
  ])
  const accounts = new Map<AccountId, Account>([
    [ALICE, account(ALICE, "alice")],
    [BOB, account(BOB, "bob")],
    [MALLORY, account(MALLORY, "mallory")],
    [
      "dealer-account" as AccountId,
      account("dealer-account" as AccountId, "dealer", { role: "dealer" }),
    ],
  ])
  const state = {
    markers: [intraledgerMarker] as Marker[],
    verified: new Map<
      string,
      {
        paymentHash: string
        senderWalletId: string
        recipientWalletId: string
        source: string
      }
    >(),
    cache: new Map<string, { value: unknown; ttl: number }>(),
    details,
    lists,
    wallets,
    accounts,
    providerCalls: 0,
    maxActive: 0,
    active: 0,
    providerDelayMs: 0,
    failProvider: false,
  }

  const provider = async <T>(fn: () => T): Promise<T | Error> => {
    state.providerCalls += 1
    state.active += 1
    state.maxActive = Math.max(state.maxActive, state.active)
    try {
      if (state.providerDelayMs)
        await new Promise((r) => setTimeout(r, state.providerDelayMs))
      if (state.failProvider) return new Error("IBEX 503")
      return fn()
    } finally {
      state.active -= 1
    }
  }

  const deps: FlashCounterpartyDeps = {
    invoiceFromHash: () => provider(() => null),
    getTransactionDetails: (id) =>
      provider(() => (state.details.get(id) ?? new Error("404")) as never),
    getAccountTransactions: ({ account_id }) =>
      provider(() => (state.lists.get(account_id) ?? []) as never),
    listMarkers: async (hash) =>
      state.markers.filter((m) => m.paymentHash === hash) as never,
    findVerified: async (hash) => state.verified.get(hash),
    recordVerified: async (record) => {
      if (!state.verified.has(record.paymentHash))
        state.verified.set(record.paymentHash, record)
      return true
    },
    listWalletIdsForAccount: async (accountId) =>
      [...state.wallets].filter(([, a]) => a === accountId).map(([w]) => w),
    findWallet: async (walletId) => {
      const accountId = state.wallets.get(walletId)
      return accountId ? ({ id: walletId, accountId } as Wallet) : new Error("no wallet")
    },
    findAccount: async (accountId) => state.accounts.get(accountId) ?? new Error("none"),
    cacheGet: async (key) => state.cache.get(key)?.value as never,
    cacheSet: async (key, value, ttl) => {
      state.cache.set(key, { value, ttl })
    },
  }

  const ask = (viewer: AccountId, lookup: FlashCounterpartyLookup, requestKey = {}) =>
    getFlashCounterpartyUsername({ requestKey, viewerAccountId: viewer, lookup, deps })

  return { state, deps, ask }
}

describe("toWalletTransactions: real IBEX list rows", () => {
  it("attaches a lookup handle (never a hash or username) to Lightning rows only", () => {
    const rows = [
      listRow({ id: SEND_ID, accountId: ALICE_USD, typeId: 2, createdAt: SENT_AT }),
      listRow({ id: RECEIVE_ID, accountId: BOB_USD, typeId: 1, createdAt: RECEIVED_AT }),
      listRow({ id: "onchain", accountId: BOB_USD, typeId: 3, createdAt: RECEIVED_AT }),
      { ...listRow({ id: "", accountId: BOB_USD, typeId: 1, createdAt: RECEIVED_AT }) },
    ]
    const [send, receive, onchain, noId] = toWalletTransactions(
      rows as unknown as GResponse200,
    )

    expect(send.settlementVia).toEqual({
      type: "lightning",
      revealedPreImage: undefined,
      flashCounterpartyLookup: {
        walletId: ALICE_USD,
        ibexTransactionId: SEND_ID,
        direction: "send",
        createdAt: new Date(SENT_AT),
        currencyId: USD_CURRENCY_ID,
      },
    })
    expect(receive.settlementVia).toMatchObject({
      flashCounterpartyLookup: { walletId: BOB_USD, direction: "receive" },
    })
    expect(onchain.settlementVia).not.toHaveProperty("flashCounterpartyLookup")
    expect(noId.settlementVia).toMatchObject({ flashCounterpartyLookup: undefined })
    // Financial fields are exactly what they were without the lookup.
    const sendVia = { ...send.settlementVia, flashCounterpartyLookup: undefined }
    expect(sendVia).toEqual({ type: "lightning", revealedPreImage: undefined })
    expect(send.memo).toBeNull()
  })
})

describe("getFlashCounterpartyUsername", () => {
  describe("legacy transfer (marker only, written before this release)", () => {
    it("names the payee without persisting a single legacy leg", async () => {
      const w = world()
      await expect(w.ask(ALICE, aliceSendLookup())).resolves.toBe("bob")
      expect(w.state.verified.size).toBe(0)
    })

    it("never treats a date, conflicting status, or a failure code as a settled debit", async () => {
      for (const patch of [
        { statusId: 0, status: { id: 0, name: "SUCCEEDED" } },
        { statusId: 3 },
        { failureId: 2 },
      ]) {
        const w = world()
        const row = sendDetails()
        w.state.details.set(SEND_ID, { ...row, payment: { ...row.payment, ...patch } })
        await expect(w.ask(ALICE, aliceSendLookup())).resolves.toBeNull()
        await expect(w.ask(BOB, bobReceiveLookup())).resolves.toBeNull()
        expect(w.state.verified.size).toBe(0)
      }
    })

    it("names the payer on the payee's receive row only after finding the payer's paid send", async () => {
      const w = world()

      await expect(w.ask(BOB, bobReceiveLookup())).resolves.toBe("alice")
      expect(w.state.verified.get(HASH)).toMatchObject({
        senderWalletId: ALICE_USD,
        recipientWalletId: BOB_USD,
        source: "history-pair",
      })
    })

    it("refuses the payer when the marker is only intent: the send failed", async () => {
      const w = world()
      w.state.details.set(SEND_ID, sendDetails({ statusId: 3 }))

      await expect(w.ask(BOB, bobReceiveLookup())).resolves.toBeNull()
      expect(w.state.verified.size).toBe(0)
    })

    it("refuses the payer when the payer's history holds no send for the hash", async () => {
      const w = world()
      w.state.details.set(SEND_ID, sendDetails({ hash: OTHER_HASH }))

      await expect(w.ask(BOB, bobReceiveLookup())).resolves.toBeNull()
      expect(w.state.verified.size).toBe(0)
      // Retried later, not remembered for 30 days.
      const [entry] = [...w.state.cache.values()]
      expect(entry).toEqual({
        value: { counterpartyWalletId: null, paymentHash: HASH },
        ttl: 24 * 60 * 60,
      })
    })

    it("names nobody on the payer's own send row while it is in flight or failed", async () => {
      for (const statusId of [1, 3]) {
        const w = world()
        w.state.details.set(SEND_ID, sendDetails({ statusId }))

        await expect(w.ask(ALICE, aliceSendLookup())).resolves.toBeNull()
        expect(w.state.verified.size).toBe(0)
      }
    })

    it("names nobody on an unsettled receive", async () => {
      const w = world()
      w.state.details.set(RECEIVE_ID, receiveDetails({ stateId: 0 }))

      await expect(w.ask(BOB, bobReceiveLookup())).resolves.toBeNull()
    })

    it("names nobody when two Flash wallets claimed the same hash", async () => {
      const w = world()
      w.state.markers.push({ ...intraledgerMarker, senderWalletId: MALLORY_USD })

      await expect(w.ask(BOB, bobReceiveLookup())).resolves.toBeNull()
    })
  })

  describe("scanned bolt11 (ln-send marker, no payee on it)", () => {
    const lnSendMarker: Marker = {
      paymentHash: HASH,
      senderWalletId: ALICE_USD,
      origin: "ln-send",
    }
    const lnSendWorld = () => {
      const w = world()
      w.state.markers = [lnSendMarker]
      return w
    }

    it("names the payer once its own settled debit carries the invoice's hash", async () => {
      const w = lnSendWorld()

      await expect(w.ask(BOB, bobReceiveLookup())).resolves.toBe("alice")
      // Bob's row, Alice's list page, Alice's matching send row.
      expect(w.state.providerCalls).toBe(3)
      // Cached only: an ln-send pair is never stored as a verified transfer.
      expect(w.state.verified.size).toBe(0)
      expect([...w.state.cache.values()]).toEqual([
        { value: { counterpartyWalletId: ALICE_USD }, ttl: 30 * 24 * 60 * 60 },
      ])
    })

    it("names nobody while the payer's debit is in flight, failed or unconfirmed", async () => {
      for (const patch of [{ statusId: 1 }, { statusId: 3 }, { failureId: 2 }]) {
        const w = lnSendWorld()
        const row = sendDetails()
        w.state.details.set(SEND_ID, { ...row, payment: { ...row.payment, ...patch } })

        await expect(w.ask(BOB, bobReceiveLookup())).resolves.toBeNull()
        expect(w.state.verified.size).toBe(0)
        expect(w.state.cache.size).toBe(0) // re-checked on the next view
      }
    })

    it("names nobody when the payer's history holds no send for the hash", async () => {
      const w = lnSendWorld()
      w.state.details.set(SEND_ID, sendDetails({ hash: OTHER_HASH }))

      await expect(w.ask(BOB, bobReceiveLookup())).resolves.toBeNull()
      expect(w.state.verified.size).toBe(0)
      expect([...w.state.cache.values()][0]?.ttl).toBe(24 * 60 * 60)
    })

    it.each([
      ["a different invoice string", BOLT11, OTHER_BOLT11],
      ["no invoice string on the payer's debit", BOLT11, null],
      ["an empty invoice string on the payer's debit", BOLT11, ""],
      ["no invoice string on the receive", null, BOLT11],
      ["an empty invoice string on the receive", "", BOLT11],
      ["a non-BOLT11 string on both legs", "sanitized", "sanitized"],
    ])(
      "names nobody when the legs share the hash but carry %s",
      async (_label, receiveBolt11, sendBolt11) => {
        const w = lnSendWorld()
        w.state.details.set(RECEIVE_ID, receiveDetails({ bolt11: receiveBolt11 }))
        w.state.details.set(SEND_ID, sendDetails({ bolt11: sendBolt11 }))

        await expect(w.ask(BOB, bobReceiveLookup())).resolves.toBeNull()
        expect(w.state.verified.size).toBe(0)
        expect([...w.state.cache.values()]).toEqual([
          { value: { counterpartyWalletId: null }, ttl: 30 * 24 * 60 * 60 },
        ])
      },
    )

    it("keeps the intraledger pair independent of the invoice strings", async () => {
      const w = world()
      w.state.details.set(RECEIVE_ID, receiveDetails({ bolt11: null }))
      w.state.details.set(SEND_ID, sendDetails({ bolt11: OTHER_BOLT11 }))

      await expect(w.ask(BOB, bobReceiveLookup())).resolves.toBe("alice")
      expect(w.state.verified.get(HASH)).toMatchObject({ source: "history-pair" })
    })

    it("names nobody when the payer's matching send is in another currency", async () => {
      const w = lnSendWorld()
      w.state.lists.set(ALICE_USD, [
        {
          ...listRow({
            id: SEND_ID,
            accountId: ALICE_USD,
            typeId: 2,
            createdAt: SENT_AT,
          }),
          currencyId: BTC_CURRENCY_ID,
        },
      ])

      await expect(w.ask(BOB, bobReceiveLookup())).resolves.toBeNull()
      expect(w.state.verified.size).toBe(0)
      expect(w.state.providerCalls).toBe(2) // no payer row opened
    })

    it("names nobody when the matching send belongs to another account", async () => {
      // The payer's list points at a row IBEX reports on Mallory's wallet.
      const w = lnSendWorld()
      w.state.details.set(SEND_ID, sendDetails({ accountId: MALLORY_USD }))

      await expect(w.ask(BOB, bobReceiveLookup())).resolves.toBeNull()
      expect(w.state.verified.size).toBe(0)

      // A list row on another account is never opened.
      const v = lnSendWorld()
      v.state.lists.set(ALICE_USD, [
        listRow({ id: SEND_ID, accountId: MALLORY_USD, typeId: 2, createdAt: SENT_AT }),
      ])

      await expect(v.ask(BOB, bobReceiveLookup())).resolves.toBeNull()
      expect(v.state.verified.size).toBe(0)
      expect(v.state.providerCalls).toBe(2)
    })

    it("names nobody when the payer's matching send is outside the time window", async () => {
      const w = lnSendWorld()
      const late = new Date(
        new Date(RECEIVED_AT).getTime() + PAIR_WINDOW_MS + 1_000,
      ).toISOString()
      w.state.lists.set(ALICE_USD, [
        listRow({ id: SEND_ID, accountId: ALICE_USD, typeId: 2, createdAt: late }),
      ])

      await expect(w.ask(BOB, bobReceiveLookup())).resolves.toBeNull()
      expect(w.state.verified.size).toBe(0)
      expect(w.state.providerCalls).toBe(2)
    })

    it("names nobody on an unsettled receive", async () => {
      const w = lnSendWorld()
      w.state.details.set(RECEIVE_ID, receiveDetails({ stateId: 2 }))

      await expect(w.ask(BOB, bobReceiveLookup())).resolves.toBeNull()
      expect(w.state.providerCalls).toBe(1)
    })

    it.each([
      ["a second Flash payer", { ...lnSendMarker, senderWalletId: MALLORY_USD }],
      [
        "an LNURL mark by another wallet",
        { ...lnSendMarker, senderWalletId: MALLORY_USD, origin: "lnurl-send" },
      ],
      ["an LNURL mark by the same wallet", { ...lnSendMarker, origin: "lnurl-send" }],
      [
        "a Flash-minted invoice for another wallet",
        { ...intraledgerMarker, recipientWalletId: MALLORY_USD },
      ],
      [
        "a split payout to this wallet",
        { paymentHash: HASH, recipientWalletId: BOB_USD, origin: "split" },
      ],
    ])("names nobody when the hash also carries %s", async (_label, extra) => {
      const w = lnSendWorld()
      w.state.markers.push(extra as Marker)

      await expect(w.ask(BOB, bobReceiveLookup())).resolves.toBeNull()
      expect(w.state.providerCalls).toBe(1) // no payer history opened
      expect(w.state.verified.size).toBe(0)
    })

    it.each([
      ["an LNURL mark alone", { ...lnSendMarker, origin: "lnurl-send" }],
      [
        "an ln-send mark that also names a payee",
        { ...lnSendMarker, recipientWalletId: MALLORY_USD },
      ],
      ["an ln-send mark without a payer", { paymentHash: HASH, origin: "ln-send" }],
      [
        "an ln-send mark by the receiving wallet",
        { ...lnSendMarker, senderWalletId: BOB_USD },
      ],
    ])("does not treat %s as a payer", async (_label, marker) => {
      const w = world()
      w.state.markers = [marker as Marker]

      await expect(w.ask(BOB, bobReceiveLookup())).resolves.toBeNull()
      expect(w.state.providerCalls).toBe(1)
      expect(w.state.verified.size).toBe(0)
    })

    it("never names anyone from the memo", async () => {
      const w = world()
      w.state.markers = []
      const row = receiveDetails()
      w.state.details.set(RECEIVE_ID, {
        ...row,
        invoice: { ...row.invoice, memo: "from @alice alice-usd-wallet" },
      })

      await expect(w.ask(BOB, bobReceiveLookup())).resolves.toBeNull()
    })

    it("does not name the viewer's own other wallet", async () => {
      const w = lnSendWorld()
      w.state.wallets.set(ALICE_USD, BOB)

      await expect(w.ask(BOB, bobReceiveLookup())).resolves.toBeNull()
    })

    it.each([
      ["a system account", { role: "dealer" }],
      ["a staff account", { role: "editor" }],
      ["an account hidden from contacts", { contactEnabled: false }],
      ["a locked account", { status: AccountStatus.Locked }],
      ["an account without a username", { username: undefined }],
    ])("does not reveal %s as the payer", async (_label, extra) => {
      const w = lnSendWorld()
      w.state.accounts.set(ALICE, account(ALICE, "alice", extra as Partial<Account>))

      await expect(w.ask(BOB, bobReceiveLookup())).resolves.toBeNull()
    })

    it("re-decides a receive cached as unnamed before this rule", async () => {
      const w = lnSendWorld()
      w.state.cache.set(`flash-counterparty:v1:${BOB_USD}:${RECEIVE_ID}`, {
        value: { counterpartyWalletId: null },
        ttl: 30 * 24 * 60 * 60,
      })

      await expect(w.ask(BOB, bobReceiveLookup())).resolves.toBe("alice")
      expect(w.state.cache.get(`flash-counterparty:v2:${BOB_USD}:${RECEIVE_ID}`)).toEqual(
        {
          value: { counterpartyWalletId: ALICE_USD },
          ttl: 30 * 24 * 60 * 60,
        },
      )
    })

    it("keeps an older cached name without calling IBEX", async () => {
      const w = world()
      w.state.markers = []
      w.state.cache.set(`flash-counterparty:v1:${BOB_USD}:${RECEIVE_ID}`, {
        value: { counterpartyWalletId: ALICE_USD },
        ttl: 30 * 24 * 60 * 60,
      })

      await expect(w.ask(BOB, bobReceiveLookup())).resolves.toBe("alice")
      expect(w.state.providerCalls).toBe(0)
    })

    it("rechecks a legacy unnamed send and recovers its recipient", async () => {
      const w = world()
      w.state.cache.set(`flash-counterparty:v1:${ALICE_USD}:${SEND_ID}`, {
        value: { counterpartyWalletId: null },
        ttl: 30 * 24 * 60 * 60,
      })

      await expect(w.ask(ALICE, aliceSendLookup())).resolves.toBe("bob")
      expect(w.state.providerCalls).toBe(1)
    })
  })

  describe("outgoing payment to a Flash-issued Lightning invoice", () => {
    const creditId = "b7418b36-d93d-47b8-99cf-832d6de6fe55"
    const issuedWorld = () => {
      const w = world()
      w.state.markers = []
      const credit = receiveDetails({ id: creditId })
      w.state.details.set(creditId, credit)
      const invoice = { ...credit.invoice, transactionId: creditId }
      w.deps.invoiceFromHash = jest.fn(async () => invoice)
      return { ...w, credit, invoice }
    }

    it("resolves on the sender's first read, even after the marker expires; refresh uses the proven wallet", async () => {
      const w = issuedWorld()
      w.state.cache.set(`flash-counterparty:v1:${ALICE_USD}:${SEND_ID}`, {
        value: { counterpartyWalletId: null },
        ttl: 3600,
      })
      await expect(w.ask(ALICE, aliceSendLookup())).resolves.toBe("bob")
      await expect(w.ask(ALICE, aliceSendLookup())).resolves.toBe("bob")
      expect(w.deps.invoiceFromHash).toHaveBeenCalledTimes(1)
      expect(w.deps.invoiceFromHash).toHaveBeenCalledWith(HASH)
      w.state.accounts.set(BOB, account(BOB, "bob", { contactEnabled: false }))
      await expect(w.ask(ALICE, aliceSendLookup())).resolves.toBeNull()
    })

    it.each([
      ["wrong hash", { hash: OTHER_HASH }],
      ["different signed invoice", { bolt11: OTHER_BOLT11 }],
      ["unsettled invoice", { stateId: 0, state: { id: 0 } }],
      ["absent credit id", { transactionId: undefined }],
      ["malformed credit id", { transactionId: "../../different-row" }],
    ])("leaves the payee unnamed for an issuer reply with %s", async (_why, override) => {
      const w = issuedWorld()
      w.deps.invoiceFromHash = async () => ({ ...w.invoice, ...override })
      await expect(w.ask(ALICE, aliceSendLookup())).resolves.toBeNull()
      expect(w.state.providerCalls).toBe(1) // only the viewer's debit
    })

    it.each([
      ["id", { id: RECEIVE_ID }],
      ["type", { transactionTypeId: 2 }],
      ["hash", { invoice: receiveDetails({ hash: OTHER_HASH }).invoice }],
      ["signed invoice", { invoice: receiveDetails({ bolt11: OTHER_BOLT11 }).invoice }],
      ["settlement", { invoice: receiveDetails({ stateId: 2 }).invoice }],
      ["wallet", { accountId: undefined }],
      ["own wallet", { accountId: ALICE_USD }],
    ])("does not name an unverified recipient (credit %s)", async (_why, override) => {
      const w = issuedWorld()
      w.state.details.set(creditId, { ...w.credit, ...override })
      await expect(w.ask(ALICE, aliceSendLookup())).resolves.toBeNull()
    })

    it("finishes the first payee lookup even on a full cold history page", async () => {
      const w = issuedWorld()
      const request = {}
      w.state.providerDelayMs = 1
      const lookups = [aliceSendLookup()]
      for (let i = 0; i < MAX_PROVIDER_CALLS_PER_REQUEST; i++) {
        const id = `unrelated-send-${i}`
        w.state.details.set(id, sendDetails({ id, hash: OTHER_HASH }))
        lookups.push({ ...aliceSendLookup(), ibexTransactionId: id as IbexTransactionId })
      }
      const names = await Promise.all(
        lookups.map((lookup) => w.ask(ALICE, lookup, request)),
      )
      expect(names[0]).toBe("bob")
      expect(names.slice(1).every((name) => name === null)).toBe(true)
      expect(w.state.maxActive).toBeLessThanOrEqual(MAX_CONCURRENT_PROVIDER_CALLS)
      expect(
        w.state.providerCalls + (w.deps.invoiceFromHash as jest.Mock).mock.calls.length,
      ).toBeLessThanOrEqual(MAX_PROVIDER_CALLS_PER_REQUEST)
    })

    it("retries a failed provider read on refresh", async () => {
      const w = issuedWorld()
      w.deps.invoiceFromHash = jest
        .fn()
        .mockResolvedValueOnce(new Error("provider unavailable"))
        .mockResolvedValue(w.invoice)
      await expect(w.ask(ALICE, aliceSendLookup())).resolves.toBeNull()
      await expect(w.ask(ALICE, aliceSendLookup())).resolves.toBe("bob")
    })
  })

  describe("persisted mapping", () => {
    it("still names both sides after the marker TTL and the cache expired", async () => {
      const w = world()
      await w.ask(BOB, bobReceiveLookup())
      w.state.markers = [] // InternalTransferInvoice TTL
      w.state.cache.clear() // Redis TTL
      w.state.lists.clear() // the payer's send has scrolled out of reach

      await expect(w.ask(ALICE, aliceSendLookup())).resolves.toBe("bob")
      await expect(w.ask(BOB, bobReceiveLookup())).resolves.toBe("alice")
    })

    it("uses a record written by the send path", async () => {
      const w = world()
      w.state.markers = []
      w.state.verified.set(HASH, {
        paymentHash: HASH,
        senderWalletId: ALICE_USD,
        recipientWalletId: BOB_USD,
        source: "send",
      })

      await expect(w.ask(BOB, bobReceiveLookup())).resolves.toBe("alice")
      expect(w.state.providerCalls).toBe(1) // only the viewer's own row
    })

    it("upgrades a cached unpaired receive once the send path records the transfer", async () => {
      const w = world()
      // Bob looks before Alice's send row is visible in her history.
      w.state.lists.set(ALICE_USD, [])
      await expect(w.ask(BOB, bobReceiveLookup())).resolves.toBeNull()
      expect([...w.state.cache.values()][0]?.ttl).toBe(24 * 60 * 60)

      // The send path then writes the durable record.
      w.state.verified.set(HASH, {
        paymentHash: HASH,
        senderWalletId: ALICE_USD,
        recipientWalletId: BOB_USD,
        source: "send",
      })
      const calls = w.state.providerCalls

      await expect(w.ask(BOB, bobReceiveLookup())).resolves.toBe("alice")
      expect(w.state.providerCalls).toBe(calls)
      expect([...w.state.cache.values()]).toEqual([
        { value: { counterpartyWalletId: ALICE_USD }, ttl: 30 * 24 * 60 * 60 },
      ])
    })

    it("keeps a cached unpaired receive unnamed when the later record is for another payee", async () => {
      const w = world()
      w.state.lists.set(ALICE_USD, [])
      await expect(w.ask(BOB, bobReceiveLookup())).resolves.toBeNull()
      w.state.verified.set(HASH, {
        paymentHash: HASH,
        senderWalletId: ALICE_USD,
        recipientWalletId: MALLORY_USD,
        source: "send",
      })
      const calls = w.state.providerCalls

      await expect(w.ask(BOB, bobReceiveLookup())).resolves.toBeNull()
      expect(w.state.providerCalls).toBe(calls)
      expect([...w.state.cache.values()][0]?.ttl).toBe(24 * 60 * 60)
    })

    it("answers from the verdict cache without calling IBEX again", async () => {
      const w = world()
      await w.ask(ALICE, aliceSendLookup())
      const calls = w.state.providerCalls

      await expect(w.ask(ALICE, aliceSendLookup())).resolves.toBe("bob")
      expect(w.state.providerCalls).toBe(calls)
    })
  })

  describe("privacy", () => {
    it("returns null for a row on a wallet the viewer does not own, without calling IBEX", async () => {
      const w = world()

      await expect(w.ask(MALLORY, bobReceiveLookup())).resolves.toBeNull()
      await expect(w.ask(MALLORY, aliceSendLookup())).resolves.toBeNull()
      expect(w.state.providerCalls).toBe(0)
    })

    it("returns null when IBEX says the row belongs to another wallet", async () => {
      const w = world()
      // A forged handle on Mallory's own wallet pointing at Alice's IBEX row.
      const forged = { ...aliceSendLookup(), walletId: MALLORY_USD as WalletId }

      await expect(w.ask(MALLORY, forged)).resolves.toBeNull()
      expect(w.state.verified.size).toBe(0)
    })

    it("does not let a verified record name a counterparty to a wallet outside the transfer", async () => {
      const w = world()
      w.state.markers = []
      w.state.verified.set(HASH, {
        paymentHash: HASH,
        senderWalletId: ALICE_USD,
        recipientWalletId: BOB_USD,
        source: "send",
      })
      w.state.details.set(
        "mallory-receive",
        receiveDetails({ id: "mallory-receive", accountId: MALLORY_USD }),
      )
      const lookup = lookupFrom(
        listRow({
          id: "mallory-receive",
          accountId: MALLORY_USD,
          typeId: 1,
          createdAt: RECEIVED_AT,
        }),
      )

      await expect(w.ask(MALLORY, lookup)).resolves.toBeNull()
    })

    it("returns null for an external payment (no Flash marker)", async () => {
      const w = world()
      w.state.markers = []

      await expect(w.ask(BOB, bobReceiveLookup())).resolves.toBeNull()
      await expect(w.ask(ALICE, aliceSendLookup())).resolves.toBeNull()
    })

    it("returns null for a Flash user's payment to an external invoice (ln-send marker)", async () => {
      const w = world()
      w.state.markers = [
        { paymentHash: HASH, senderWalletId: ALICE_USD, origin: "ln-send" },
      ]

      await expect(w.ask(ALICE, aliceSendLookup())).resolves.toBeNull()
    })

    it.each([
      ["a system account", { role: "dealer" }],
      ["a staff account", { role: "editor" }],
      ["an account hidden from contacts", { contactEnabled: false }],
      ["a locked account", { status: AccountStatus.Locked }],
      ["an account without a username", { username: undefined }],
    ])("does not reveal %s", async (_label, extra) => {
      const w = world()
      w.state.accounts.set(BOB, account(BOB, "bob", extra as Partial<Account>))

      await expect(w.ask(ALICE, aliceSendLookup())).resolves.toBeNull()
    })

    it("does not name the viewer's own account on a transfer between its wallets", async () => {
      const w = world()
      w.state.wallets.set(BOB_USD, ALICE)

      await expect(w.ask(ALICE, aliceSendLookup())).resolves.toBeNull()
    })

    it("returns null for a signed-out caller", async () => {
      const w = world()
      await expect(
        getFlashCounterpartyUsername({
          requestKey: {},
          viewerAccountId: undefined,
          lookup: aliceSendLookup(),
          deps: w.deps,
        }),
      ).resolves.toBeNull()
      expect(w.state.providerCalls).toBe(0)
    })
  })

  describe("provider failures and limits", () => {
    it("fails soft on a transient IBEX error and recovers on the next request", async () => {
      const w = world()
      w.state.failProvider = true

      await expect(w.ask(ALICE, aliceSendLookup())).resolves.toBeNull()
      expect(w.state.cache.size).toBe(0)

      w.state.failProvider = false
      await expect(w.ask(ALICE, aliceSendLookup())).resolves.toBe("bob")
    })

    it("fails soft on a marker read error", async () => {
      const w = world()
      w.deps.listMarkers = async () => new Error("mongo down") as never

      await expect(w.ask(ALICE, aliceSendLookup())).resolves.toBeNull()
      expect(w.state.cache.size).toBe(0)
    })

    it("remembers a send with no marker as unnamed", async () => {
      const w = world()
      w.state.markers = []

      await expect(w.ask(ALICE, aliceSendLookup())).resolves.toBeNull()
      const [entry] = [...w.state.cache.values()]
      expect(entry.value).toEqual({ counterpartyWalletId: null })
    })

    it("caps IBEX calls and concurrency per request", async () => {
      const w = world()
      w.state.providerDelayMs = 5
      const rows = Array.from({ length: 40 }, (_, i) => {
        const id = `bob-receive-${i}`
        w.state.details.set(id, receiveDetails({ id, hash: `${i}`.padStart(64, "0") }))
        return lookupFrom(
          listRow({ id, accountId: BOB_USD, typeId: 1, createdAt: RECEIVED_AT }),
        )
      })
      const requestKey = {}

      const results = await Promise.all(
        rows.map((lookup) =>
          getFlashCounterpartyUsername({
            requestKey,
            viewerAccountId: BOB,
            lookup,
            deps: w.deps,
          }),
        ),
      )

      expect(results.every((r) => r === null)).toBe(true)
      expect(w.state.providerCalls).toBe(MAX_PROVIDER_CALLS_PER_REQUEST)
      expect(w.state.maxActive).toBeLessThanOrEqual(MAX_CONCURRENT_PROVIDER_CALLS)
    })

    it("dedupes the same row within one request", async () => {
      const w = world()
      const requestKey = {}
      const lookup = aliceSendLookup()

      const [a, b] = await Promise.all([
        getFlashCounterpartyUsername({
          requestKey,
          viewerAccountId: ALICE,
          lookup,
          deps: w.deps,
        }),
        getFlashCounterpartyUsername({
          requestKey,
          viewerAccountId: ALICE,
          lookup,
          deps: w.deps,
        }),
      ])

      expect([a, b]).toEqual(["bob", "bob"])
      expect(w.state.providerCalls).toBe(1)
    })

    it("returns null at the time limit and warms the cache in the background", async () => {
      const w = world()
      w.state.providerDelayMs = 50

      await expect(
        getFlashCounterpartyUsername({
          requestKey: {},
          viewerAccountId: ALICE,
          lookup: aliceSendLookup(),
          deps: w.deps,
          timeoutMs: 5,
        }),
      ).resolves.toBeNull()

      await new Promise((r) => setTimeout(r, 120))
      expect([...w.state.cache.values()][0]?.value).toEqual({
        counterpartyWalletId: BOB_USD,
      })
    })

    it("does not wait for IBEX when asked not to, and answers the next request from the cache", async () => {
      const w = world()
      w.state.providerDelayMs = 20
      const ask = () =>
        getFlashCounterpartyUsername({
          requestKey: {},
          viewerAccountId: ALICE,
          lookup: aliceSendLookup(),
          deps: w.deps,
          waitForProvider: false,
        })

      await expect(ask()).resolves.toBeNull()
      expect(w.state.cache.size).toBe(0)

      await new Promise((r) => setTimeout(r, 100))
      const calls = w.state.providerCalls
      await expect(ask()).resolves.toBe("bob")
      expect(w.state.providerCalls).toBe(calls)
    })

    it("joins a lookup an earlier request started instead of repeating it", async () => {
      const w = world()
      w.state.providerDelayMs = 20

      const names = await Promise.all([
        w.ask(ALICE, aliceSendLookup()),
        w.ask(ALICE, aliceSendLookup()),
      ])

      expect(names).toEqual(["bob", "bob"])
      expect(w.state.providerCalls).toBe(1)
    })
  })
})
