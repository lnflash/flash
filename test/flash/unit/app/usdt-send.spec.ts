import {
  Quote,
  QUOTE_TTL_MS,
  ReadOutcome,
  Send,
  SendPatch,
  SubmitOutcome,
  SUBMIT_STALE_MS,
  UsdtSendError,
  UsdtSendProvider,
  usdtSendService,
  UsdtSendStatus,
  UsdtSendStore,
  presentQuote,
  presentSend,
} from "@app/usdt-send/send"
import {
  formatUsdtMicro,
  keccak256Hex,
  parseEthereumAddress,
  parseUsdtMicro,
  readIbexCryptoSend,
  toChecksumAddress,
} from "@domain/usdt-send"
import { ibexUsdtSendProvider } from "@services/usdt-send/ibex-provider"
import {
  SIM_BALANCE_MICRO,
  simulatedTxHash,
  simulatedUsdtSendProvider,
} from "@services/usdt-send/simulated-provider"

jest.mock("@services/usdt-send/store", () => ({}))
jest.mock("@services/ibex/client", () => ({ __esModule: true, default: {} }))
jest.mock("@services/mongoose/wallets", () => ({ WalletsRepository: () => ({}) }))
jest.mock("@services/rate-limit", () => ({ consumeLimiter: jest.fn() }))

// --- in-memory store with the same uniqueness as the Mongo indexes ---------
function memoryStore() {
  const quotes = new Map<string, Quote>()
  const sends = new Map<string, Send>()
  let clock = () => new Date()
  const store: UsdtSendStore & {
    sends: Map<string, Send>
    setClock(c: () => Date): void
  } = {
    sends,
    setClock: (c) => (clock = c),
    async insertQuote(q) {
      quotes.set(q.id, { ...q })
    },
    async getQuote(accountId, id) {
      const q = quotes.get(id)
      return q && q.accountId === accountId ? { ...q } : null
    },
    async insertSend(s) {
      // Yield first, as a real store does, so concurrent callers interleave.
      await Promise.resolve()
      for (const o of sends.values())
        if (
          (o.accountId === s.accountId && o.idempotencyKey === s.idempotencyKey) ||
          o.quoteId === s.quoteId
        )
          return "duplicate"
      if (s.simulated) {
        const debited = [...sends.values()]
          .filter(
            (old) =>
              old.simulated && old.accountId === s.accountId && old.status !== "FAILED",
          )
          .reduce((sum, old) => sum + BigInt(old.totalMicro), 0n)
        if (debited + BigInt(s.totalMicro) > SIM_BALANCE_MICRO)
          return "insufficient_balance"
      }
      sends.set(s.id, { ...s })
      return "inserted"
    },
    async findSendByKey(accountId, key) {
      for (const o of sends.values())
        if (o.accountId === accountId && o.idempotencyKey === key) return { ...o }
      return null
    },
    async findSendByQuote(quoteId) {
      for (const o of sends.values()) if (o.quoteId === quoteId) return { ...o }
      return null
    },
    async getSend(accountId, id) {
      const s = sends.get(id)
      return s && s.accountId === accountId ? { ...s } : null
    },
    async transition(id, from: UsdtSendStatus[], patch: SendPatch) {
      const s = sends.get(id)
      if (!s || !from.includes(s.status)) return null
      if (
        s.providerTransactionId &&
        patch.providerTransactionId &&
        s.providerTransactionId !== patch.providerTransactionId
      )
        return null
      Object.assign(s, patch, { updatedAt: clock() })
      return { ...s }
    },
    async touch(id, at) {
      const s = sends.get(id)
      if (s) s.checkedAt = at
    },
    async listSends(accountId, simulated, limit) {
      return [...sends.values()]
        .filter((s) => s.accountId === accountId && s.simulated === simulated)
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
        .slice(0, limit)
        .map((s) => ({ ...s }))
    },
  }
  return store
}

const ACCOUNT = "acct-1"
const WALLET = "usdt-wallet-1"
const ADDRESS = "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed" // EIP-55 vector
const KEY = "11111111-2222-4333-8444-555555555555"
const KEY2 = "66666666-7777-4888-9999-aaaaaaaaaaaa"

function setup(provider?: UsdtSendProvider) {
  let t = Date.parse("2026-11-30T12:00:00Z")
  const now = () => new Date(t)
  const advance = (ms: number) => (t += ms)
  const store = memoryStore()
  store.setClock(now)
  let n = 0
  const sim = simulatedUsdtSendProvider({
    now,
    debitedMicro: async (accountId) =>
      [...store.sends.values()]
        .filter((s) => s.accountId === accountId && s.simulated && s.status !== "FAILED")
        .reduce((sum, s) => sum + BigInt(s.totalMicro), 0n),
  })
  const p = provider ?? sim
  const submitSpy = jest.spyOn(p, "submit")
  const limit = jest.fn(async () => undefined)
  const reports: string[] = []
  const svc = usdtSendService({
    store,
    provider: p,
    usdtWalletOf: async (accountId) => (accountId === ACCOUNT ? WALLET : undefined),
    limit,
    now,
    newId: () => `id-${++n}`,
    report: (e) => reports.push(e),
  })
  return { svc, store, advance, submitSpy, limit, reports, now }
}

const code = async (p: Promise<unknown>) => {
  try {
    await p
  } catch (e) {
    if (e instanceof UsdtSendError) return e.code
    throw e
  }
  return "no-error"
}

// ---------------------------------------------------------------------------
describe("amounts and addresses", () => {
  it("parses USDT decimals exactly into micro-units and refuses anything else", () => {
    expect(parseUsdtMicro("12")).toBe(12_000_000n)
    expect(parseUsdtMicro("12.5")).toBe(12_500_000n)
    expect(parseUsdtMicro("0.000001")).toBe(1n)
    for (const bad of ["", "-1", "1e3", "1,000", "1.0000001", "01", ".5", "1.", 5, null])
      expect(parseUsdtMicro(bad)).toBeUndefined()
    expect(formatUsdtMicro(12_500_000n)).toBe("12.50")
    expect(formatUsdtMicro(1n)).toBe("0.000001")
    expect(formatUsdtMicro(101_250_000n)).toBe("101.25")
  })

  it("implements Ethereum's Keccak-256", () => {
    expect(keccak256Hex(new Uint8Array())).toBe(
      "c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470",
    )
    expect(keccak256Hex(new TextEncoder().encode("abc"))).toBe(
      "4e03657aea45a94fc7d47ba826c8d667c0d1e6e33a64a036ec44f58fa12d6c45",
    )
    // Crosses the 136-byte rate boundary.
    expect(keccak256Hex(new Uint8Array(200).fill(0x61))).toHaveLength(64)
  })

  it("checks EIP-55 on mixed case and refuses the zero address", () => {
    for (const v of [
      "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed",
      "0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359",
      "0xdbF03B407c01E7cD3CBea99509d93f8DDDC8C6FB",
      "0xD1220A0cf47c7B9Be7A2E6BA89F429762e7b9aDb",
    ]) {
      expect(toChecksumAddress(v.slice(2).toLowerCase())).toBe(v)
      expect(parseEthereumAddress(v)).toBe(v.toLowerCase())
    }
    expect(parseEthereumAddress(ADDRESS.toLowerCase())).toBe(ADDRESS.toLowerCase())
    expect(
      parseEthereumAddress("0x5AAEB6053F3E94C9B9A09F33669435E7EF1BEAED"),
    ).toBeDefined()
    expect(
      parseEthereumAddress("0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAeD"),
    ).toBeUndefined()
    expect(parseEthereumAddress(`0x${"0".repeat(40)}`)).toBeUndefined()
    expect(
      parseEthereumAddress("5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed"),
    ).toBeUndefined()
    expect(parseEthereumAddress("TQ5NmbKkfoYmA8ExjXr3B3DSx7v6mX5tTe")).toBeUndefined()
  })
})

describe("IBEX crypto-send read-back (documented lifecycle only)", () => {
  const tx = (o: Record<string, unknown> = {}) => ({
    id: "cf374825-d8ae-420d-9f23-db98bd99cb0c",
    accountId: WALLET,
    amount: 25,
    currencyId: 29,
    transactionTypeId: 10,
    status: "pending",
    ...o,
  })
  const expect25 = { transactionId: tx().id, accountId: WALLET, amountMicro: 25_000_000n }

  it.each([
    ["prepared", "pending"],
    ["pending", "pending"],
    ["completed", "completed"],
    ["failed", "failed"],
  ])("maps %s to %s", (raw, mapped) => {
    expect(readIbexCryptoSend(tx({ status: raw }), expect25)).toMatchObject({
      ok: true,
      status: mapped,
    })
  })

  it("refuses refunded, unknown and missing statuses rather than guessing", () => {
    for (const s of ["refunded", "settled", "", undefined])
      expect(readIbexCryptoSend(tx({ status: s }), expect25).ok).toBe(false)
  })

  it("refuses another type, account or amount", () => {
    expect(readIbexCryptoSend(tx({ transactionTypeId: 9 }), expect25)).toEqual({
      ok: false,
      reason: "type",
    })
    expect(readIbexCryptoSend(tx({ accountId: "other" }), expect25).ok).toBe(false)
    expect(readIbexCryptoSend(tx({ amount: 26.25 }), expect25).ok).toBe(false)
  })

  it.each([
    { id: "not-the-recorded-id" },
    { currencyId: 1 },
    { currencyId: undefined },
    { amount: 25.0000004 },
    { amount: null },
  ])("refuses a mismatched or incomplete transaction %p", (fields) => {
    expect(readIbexCryptoSend(tx(fields), expect25).ok).toBe(false)
  })
})

// ---------------------------------------------------------------------------
describe("simulated send through the service boundary", () => {
  it("reports a labelled simulated capability with fixture limits and balance", async () => {
    const { svc } = setup()
    expect(await svc.capability(ACCOUNT)).toEqual({
      mode: "SIMULATED",
      simulated: true,
      network: "ethereum",
      asset: "USDT",
      walletId: WALLET,
      minAmount: "1.00",
      maxAmount: "1000.00",
      simulatedBalance: "500.00",
      unavailableReason: null,
    })
    expect((await svc.capability("no-wallet")).unavailableReason).toBe("NO_USDT_WALLET")
  })

  it("quotes exact amount, fee and total, then sends that quote once and completes", async () => {
    const { svc, advance, submitSpy } = setup()
    const quote = await svc.createQuote(ACCOUNT, {
      walletId: WALLET,
      address: ADDRESS,
      amount: "25",
    })
    expect(presentQuote(quote)).toEqual({
      id: "id-1",
      simulated: true,
      network: "ethereum",
      asset: "USDT",
      address: ADDRESS.toLowerCase(),
      amount: "25.00",
      fee: "1.25",
      total: "26.25",
      expiresAt: "2026-11-30T12:02:00.000Z",
    })

    let send = await svc.submit(ACCOUNT, { quoteId: quote.id, idempotencyKey: KEY })
    expect(send).toMatchObject({
      status: "PENDING",
      amountMicro: "25000000",
      feeMicro: "1250000",
      totalMicro: "26250000",
      providerTransactionId: "sim_id-2",
    })
    expect(send.txHash).toBeUndefined()

    advance(6_000)
    send = await svc.get(ACCOUNT, send.id)
    expect(send).toMatchObject({ status: "PENDING", txHash: simulatedTxHash(send.id) })
    advance(10_000)
    send = await svc.get(ACCOUNT, send.id)
    expect(send.status).toBe("COMPLETED")
    expect(presentSend(send)).toMatchObject({
      amount: "25.00",
      fee: "1.25",
      total: "26.25",
    })

    // Reopening, retrying the approval, or listing never sends again.
    expect(
      (await svc.submit(ACCOUNT, { quoteId: quote.id, idempotencyKey: KEY })).id,
    ).toBe(send.id)
    expect((await svc.list(ACCOUNT)).map((s) => s.id)).toEqual([send.id])
    expect(submitSpy).toHaveBeenCalledTimes(1)
    expect((await svc.capability(ACCOUNT)).simulatedBalance).toBe("473.75")
  })

  it("refuses invalid input before quoting", async () => {
    const { svc, limit } = setup()
    const q = (o: Partial<{ walletId: string; address: string; amount: string }>) =>
      code(
        svc.createQuote(ACCOUNT, {
          walletId: WALLET,
          address: ADDRESS,
          amount: "5",
          ...o,
        }),
      )
    expect(await q({ walletId: "someone-elses" })).toBe("NOT_YOUR_WALLET")
    expect(await q({ address: "0x123" })).toBe("INVALID_ADDRESS")
    expect(await q({ amount: "0" })).toBe("INVALID_AMOUNT")
    expect(await q({ amount: "5.1234567" })).toBe("INVALID_AMOUNT")
    expect(await q({ amount: "0.99" })).toBe("BELOW_MINIMUM")
    expect(await q({ amount: "1000.01" })).toBe("ABOVE_MAXIMUM")
    expect(limit).not.toHaveBeenCalled()
    expect(await q({ amount: "499.00" })).toBe("INSUFFICIENT_BALANCE") // 499 + 1.25 > 500
    expect(await q({ amount: "7.12" })).toBe("FEE_QUOTE_UNAVAILABLE")
    expect(
      await code(
        svc.createQuote("no-wallet", { walletId: WALLET, address: ADDRESS, amount: "5" }),
      ),
    ).toBe("UNAVAILABLE")
  })

  it("refuses an expired quote and never submits it", async () => {
    const { svc, advance, submitSpy } = setup()
    const quote = await svc.createQuote(ACCOUNT, {
      walletId: WALLET,
      address: ADDRESS,
      amount: "5",
    })
    advance(QUOTE_TTL_MS)
    expect(
      await code(svc.submit(ACCOUNT, { quoteId: quote.id, idempotencyKey: KEY })),
    ).toBe("QUOTE_EXPIRED")
    expect(submitSpy).not.toHaveBeenCalled()
  })

  it("never calls the provider when the quote expires while waiting for the durable reservation", async () => {
    const { svc, store, advance, submitSpy } = setup()
    const q = await svc.createQuote(ACCOUNT, {
      walletId: WALLET,
      address: ADDRESS,
      amount: "498.75",
    })
    const insert = store.insertSend.bind(store)
    jest.spyOn(store, "insertSend").mockImplementationOnce(async (send) => {
      advance(QUOTE_TTL_MS)
      return insert(send)
    })
    const approval = { quoteId: q.id, idempotencyKey: KEY }
    const first = await svc.submit(ACCOUNT, approval)
    expect(first).toMatchObject({ status: "FAILED", failureReason: "QUOTE_EXPIRED" })
    expect(await svc.submit(ACCOUNT, approval)).toEqual(first)
    expect((await svc.capability(ACCOUNT)).simulatedBalance).toBe("500.00")
    expect(submitSpy).not.toHaveBeenCalled()
  })

  it("rechecks a competing approval before declaring a quote expired", async () => {
    const { svc, store, advance, submitSpy } = setup()
    const q = await svc.createQuote(ACCOUNT, {
      walletId: WALLET,
      address: ADDRESS,
      amount: "5",
    })
    const approval = { quoteId: q.id, idempotencyKey: KEY }
    const prior = await svc.submit(ACCOUNT, approval)
    advance(QUOTE_TTL_MS)
    // Simulate two earlier reads that completed just before the winning insert.
    jest.spyOn(store, "findSendByKey").mockResolvedValueOnce(null)
    jest.spyOn(store, "findSendByQuote").mockResolvedValueOnce(null)
    expect((await svc.submit(ACCOUNT, approval)).id).toBe(prior.id)
    expect(submitSpy).toHaveBeenCalledTimes(1)
  })

  it("scopes quotes and sends to the signed-in account", async () => {
    const { svc } = setup()
    const quote = await svc.createQuote(ACCOUNT, {
      walletId: WALLET,
      address: ADDRESS,
      amount: "5",
    })
    const send = await svc.submit(ACCOUNT, { quoteId: quote.id, idempotencyKey: KEY })
    expect(await code(svc.get("acct-2", send.id))).toBe("NOT_FOUND")
    expect(
      await code(svc.submit("acct-2", { quoteId: quote.id, idempotencyKey: KEY2 })),
    ).toBe("UNAVAILABLE")
    expect(await svc.list("acct-2")).toEqual([])
  })

  it("refuses a malformed idempotency key", async () => {
    const { svc } = setup()
    expect(
      await code(svc.submit(ACCOUNT, { quoteId: "q", idempotencyKey: "short" })),
    ).toBe("INVALID_IDEMPOTENCY_KEY")
  })
})

describe("recover a send by its quote", () => {
  it("returns the owning account's receipt for the quoted send", async () => {
    const provider = simulatedUsdtSendProvider({ debitedMicro: async () => 0n })
    const { svc, advance } = setup(provider)
    const quote = await svc.createQuote(ACCOUNT, {
      walletId: WALLET,
      address: ADDRESS,
      amount: "5",
    })
    const send = await svc.submit(ACCOUNT, {
      quoteId: quote.id,
      idempotencyKey: KEY,
    })
    const read = jest.spyOn(provider, "read")
    advance(6_000)
    const recovered = await svc.getByQuote(ACCOUNT, quote.id)
    expect(recovered.id).toBe(send.id)
    expect(presentSend(recovered)).toMatchObject({
      quoteId: quote.id,
      amount: "5.00",
    })
    expect(read).toHaveBeenCalledTimes(1)
  })

  it("denies another account and a missing quote as NOT_FOUND without reading the provider", async () => {
    const provider = simulatedUsdtSendProvider({ debitedMicro: async () => 0n })
    const { svc } = setup(provider)
    const quote = await svc.createQuote(ACCOUNT, {
      walletId: WALLET,
      address: ADDRESS,
      amount: "5",
    })
    await svc.submit(ACCOUNT, { quoteId: quote.id, idempotencyKey: KEY })
    const read = jest.spyOn(provider, "read")
    expect(await code(svc.getByQuote("acct-2", quote.id))).toBe("NOT_FOUND")
    expect(await code(svc.getByQuote(ACCOUNT, "missing-quote"))).toBe("NOT_FOUND")
    expect(read).not.toHaveBeenCalled()
  })
})

describe("one approval is one transfer", () => {
  it("returns the same send for the same key and for the same quote under another key", async () => {
    const { svc, submitSpy } = setup()
    const quote = await svc.createQuote(ACCOUNT, {
      walletId: WALLET,
      address: ADDRESS,
      amount: "5",
    })
    const a = await svc.submit(ACCOUNT, { quoteId: quote.id, idempotencyKey: KEY })
    const b = await svc.submit(ACCOUNT, { quoteId: quote.id, idempotencyKey: KEY })
    const c = await svc.submit(ACCOUNT, { quoteId: quote.id, idempotencyKey: KEY2 })
    expect(new Set([a.id, b.id, c.id]).size).toBe(1)
    expect(submitSpy).toHaveBeenCalledTimes(1)
  })

  it("refuses to reuse a key for a different quote", async () => {
    const { svc } = setup()
    const q1 = await svc.createQuote(ACCOUNT, {
      walletId: WALLET,
      address: ADDRESS,
      amount: "5",
    })
    const q2 = await svc.createQuote(ACCOUNT, {
      walletId: WALLET,
      address: ADDRESS,
      amount: "6",
    })
    await svc.submit(ACCOUNT, { quoteId: q1.id, idempotencyKey: KEY })
    expect(await code(svc.submit(ACCOUNT, { quoteId: q2.id, idempotencyKey: KEY }))).toBe(
      "IDEMPOTENCY_KEY_REUSED",
    )
  })

  it("lets only one of many concurrent submits reach the provider", async () => {
    const { svc, submitSpy } = setup()
    const quote = await svc.createQuote(ACCOUNT, {
      walletId: WALLET,
      address: ADDRESS,
      amount: "5",
    })
    const results = await Promise.all([
      svc.submit(ACCOUNT, { quoteId: quote.id, idempotencyKey: KEY }),
      svc.submit(ACCOUNT, { quoteId: quote.id, idempotencyKey: KEY }),
      svc.submit(ACCOUNT, { quoteId: quote.id, idempotencyKey: KEY2 }),
    ])
    expect(new Set(results.map((r) => r.id)).size).toBe(1)
    expect(submitSpy).toHaveBeenCalledTimes(1)
  })

  it("reserves the last simulated funds only once across separate approvals", async () => {
    const { svc, submitSpy } = setup()
    const args = { walletId: WALLET, address: ADDRESS, amount: "498.75" }
    const [a, b] = await Promise.all([
      svc.createQuote(ACCOUNT, args),
      svc.createQuote(ACCOUNT, args),
    ])
    const approve = (q: Quote, key: string) =>
      svc.submit(ACCOUNT, { quoteId: q.id, idempotencyKey: key })
    const result = await Promise.all([code(approve(a, KEY)), code(approve(b, KEY2))])
    expect(result.sort()).toEqual(["INSUFFICIENT_BALANCE", "no-error"])
    expect((await svc.capability(ACCOUNT)).simulatedBalance).toBe("0.00")
    expect(submitSpy).toHaveBeenCalledTimes(1)
  })

  it("records a definitive provider refusal as FAILED, with nothing debited", async () => {
    const { svc } = setup()
    const quote = await svc.createQuote(ACCOUNT, {
      walletId: WALLET,
      address: ADDRESS,
      amount: "5.13",
    })
    const send = await svc.submit(ACCOUNT, { quoteId: quote.id, idempotencyKey: KEY })
    expect(send).toMatchObject({ status: "FAILED", failureReason: "PROVIDER_REJECTED" })
    expect((await svc.capability(ACCOUNT)).simulatedBalance).toBe("500.00")
  })

  it("reports a network failure after acceptance as FAILED only when the provider says so", async () => {
    const { svc, advance } = setup()
    const quote = await svc.createQuote(ACCOUNT, {
      walletId: WALLET,
      address: ADDRESS,
      amount: "5.66",
    })
    let send = await svc.submit(ACCOUNT, { quoteId: quote.id, idempotencyKey: KEY })
    expect(send.status).toBe("PENDING")
    advance(11_000)
    send = await svc.get(ACCOUNT, send.id)
    expect(send).toMatchObject({ status: "FAILED", failureReason: "PROVIDER_FAILED" })
  })

  it("completes without a network hash when the provider gives none", async () => {
    const { svc, advance } = setup()
    const quote = await svc.createQuote(ACCOUNT, {
      walletId: WALLET,
      address: ADDRESS,
      amount: "5.77",
    })
    const send = await svc.submit(ACCOUNT, { quoteId: quote.id, idempotencyKey: KEY })
    advance(11_000)
    const done = await svc.get(ACCOUNT, send.id)
    expect(done.status).toBe("COMPLETED")
    expect(presentSend(done).txHash).toBeNull()
  })
})

describe("uncertain outcomes", () => {
  it("keeps a lost submit UNCERTAIN, never resubmits, and settles it when the provider shows it", async () => {
    const { svc, advance, submitSpy } = setup()
    const quote = await svc.createQuote(ACCOUNT, {
      walletId: WALLET,
      address: ADDRESS,
      amount: "5.42",
    })
    let send = await svc.submit(ACCOUNT, { quoteId: quote.id, idempotencyKey: KEY })
    expect(send.status).toBe("UNCERTAIN")
    // The app retries the same approval after the timeout: same send, no new transfer.
    advance(4_000)
    send = await svc.submit(ACCOUNT, { quoteId: quote.id, idempotencyKey: KEY })
    expect(send.status).toBe("UNCERTAIN")
    // A user who taps Send again on the same quote also gets the same send.
    expect(
      (await svc.submit(ACCOUNT, { quoteId: quote.id, idempotencyKey: KEY2 })).id,
    ).toBe(send.id)
    // Funds may have moved: the uncertain total stays reserved.
    expect((await svc.capability(ACCOUNT)).simulatedBalance).toBe("493.33")
    advance(20_000)
    send = await svc.get(ACCOUNT, send.id)
    expect(send).toMatchObject({
      status: "COMPLETED",
      providerTransactionId: `sim_${send.id}`,
    })
    expect(submitSpy).toHaveBeenCalledTimes(1)
  })

  it("never turns 'not found' into FAILED", async () => {
    const { svc, advance } = setup()
    const quote = await svc.createQuote(ACCOUNT, {
      walletId: WALLET,
      address: ADDRESS,
      amount: "5.99",
    })
    const send = await svc.submit(ACCOUNT, { quoteId: quote.id, idempotencyKey: KEY })
    for (let i = 0; i < 5; i++) {
      advance(60_000)
      expect((await svc.get(ACCOUNT, send.id)).status).toBe("UNCERTAIN")
    }
  })

  it("returns the stored terminal outcome when a slower concurrent read has no answer", async () => {
    const provider = simulatedUsdtSendProvider({ debitedMicro: async () => 0n })
    const { svc, advance, submitSpy } = setup(provider)
    const quote = await svc.createQuote(ACCOUNT, {
      walletId: WALLET,
      address: ADDRESS,
      amount: "5",
    })
    const send = await svc.submit(ACCOUNT, { quoteId: quote.id, idempotencyKey: KEY })
    advance(6_000)
    let finishRead: (answer: ReadOutcome) => void = () => undefined
    jest
      .spyOn(provider, "read")
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishRead = resolve
          }),
      )
      .mockResolvedValueOnce({
        kind: "found",
        transactionId: send.providerTransactionId!,
        status: "completed",
      })
    const slower = svc.get(ACCOUNT, send.id)
    await new Promise(setImmediate)
    expect((await svc.get(ACCOUNT, send.id)).status).toBe("COMPLETED")
    finishRead({ kind: "unavailable" })
    expect((await slower).status).toBe("COMPLETED")
    expect(submitSpy).toHaveBeenCalledTimes(1)
  })

  it("treats a thrown provider submit as UNCERTAIN", async () => {
    const provider = throwingProvider()
    const { svc } = setup(provider)
    const quote = await svc.createQuote(ACCOUNT, {
      walletId: WALLET,
      address: ADDRESS,
      amount: "5",
    })
    const send = await svc.submit(ACCOUNT, { quoteId: quote.id, idempotencyKey: KEY })
    expect(send.status).toBe("UNCERTAIN")
  })

  it.each([
    [
      { kind: "accepted", transactionId: "tx-late", status: "pending" },
      { status: "PENDING", providerTransactionId: "tx-late" },
    ],
    [
      { kind: "rejected", reason: "refused" },
      { status: "FAILED", failureReason: "PROVIDER_REJECTED" },
    ],
  ] as const)(
    "settles a send marked UNCERTAIN mid-call with the late answer %j, once",
    async (outcome, expected) => {
      const { provider, answer } = slowProvider()
      const { svc, store, advance, submitSpy } = setup(provider)
      const quote = await svc.createQuote(ACCOUNT, {
        walletId: WALLET,
        address: ADDRESS,
        amount: "5",
      })
      const inFlight = svc.submit(ACCOUNT, { quoteId: quote.id, idempotencyKey: KEY })
      await new Promise(setImmediate) // stored SUBMITTING, provider call in flight
      const [id] = store.sends.keys()
      advance(SUBMIT_STALE_MS + 1)
      expect((await svc.get(ACCOUNT, id)).status).toBe("UNCERTAIN")
      answer(outcome)
      expect(await inFlight).toMatchObject(expected)
      // The app's retry after its lost response gets the same send, never a second submit.
      expect(
        await svc.submit(ACCOUNT, { quoteId: quote.id, idempotencyKey: KEY }),
      ).toMatchObject({ id, ...expected })
      expect(submitSpy).toHaveBeenCalledTimes(1)
    },
  )

  it("moves a send interrupted mid-submit to UNCERTAIN without submitting it", async () => {
    const { svc, store, advance, submitSpy, reports } = setup()
    const quote = await svc.createQuote(ACCOUNT, {
      walletId: WALLET,
      address: ADDRESS,
      amount: "5",
    })
    // As if the process died between storing the send and calling the provider.
    const at = new Date(Date.parse("2026-11-30T12:00:00Z"))
    await store.insertSend({
      id: "crashed",
      accountId: ACCOUNT,
      walletId: WALLET,
      simulated: true,
      quoteId: quote.id,
      idempotencyKey: KEY,
      address: quote.address,
      amountMicro: quote.amountMicro,
      feeMicro: quote.feeMicro,
      totalMicro: quote.totalMicro,
      status: "SUBMITTING",
      createdAt: at,
      updatedAt: at,
    })
    expect(
      (await svc.submit(ACCOUNT, { quoteId: quote.id, idempotencyKey: KEY })).status,
    ).toBe("SUBMITTING")
    advance(SUBMIT_STALE_MS + 1)
    const send = await svc.get(ACCOUNT, "crashed")
    expect(["UNCERTAIN", "PENDING", "COMPLETED"]).toContain(send.status)
    expect(send.status).not.toBe("FAILED")
    expect(reports).toContain("submit_interrupted")
    expect(submitSpy).not.toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------
describe("live IBEX adapter is fail-closed", () => {
  it("reports PROVIDER_CONTRACT_UNVERIFIED and refuses to quote or submit", async () => {
    const getTransaction = jest.fn()
    const provider = ibexUsdtSendProvider({ getTransaction })
    const { svc, submitSpy } = setup(provider)
    expect(await svc.capability(ACCOUNT)).toMatchObject({
      mode: "UNAVAILABLE",
      simulated: false,
      unavailableReason: "PROVIDER_CONTRACT_UNVERIFIED",
      walletId: null,
    })
    expect(
      await code(
        svc.createQuote(ACCOUNT, { walletId: WALLET, address: ADDRESS, amount: "5" }),
      ),
    ).toBe("UNAVAILABLE")
    expect(await code(svc.submit(ACCOUNT, { quoteId: "q", idempotencyKey: KEY }))).toBe(
      "UNAVAILABLE",
    )
    expect(submitSpy).not.toHaveBeenCalled()
    expect(getTransaction).not.toHaveBeenCalled()
  })

  it("does not show simulated sends in live mode", async () => {
    const sim = setup()
    const quote = await sim.svc.createQuote(ACCOUNT, {
      walletId: WALLET,
      address: ADDRESS,
      amount: "5",
    })
    const send = await sim.svc.submit(ACCOUNT, { quoteId: quote.id, idempotencyKey: KEY })
    const live = usdtSendService({
      store: sim.store,
      provider: ibexUsdtSendProvider({ getTransaction: jest.fn() }),
      usdtWalletOf: async () => WALLET,
      limit: async () => undefined,
    })
    expect(await live.list(ACCOUNT)).toEqual([])
    expect(await code(live.get(ACCOUNT, send.id))).toBe("NOT_FOUND")
    expect(await code(live.getByQuote(ACCOUNT, quote.id))).toBe("NOT_FOUND")
    expect(
      await code(live.submit(ACCOUNT, { quoteId: quote.id, idempotencyKey: KEY })),
    ).toBe("NOT_FOUND")
  })

  it("reads back a send by provider id with the documented lifecycle; errors leave it unchanged", async () => {
    const send = {
      id: "s1",
      walletId: WALLET,
      amountMicro: "25000000",
      providerTransactionId: "tx-1",
    } as Send
    const transaction = {
      id: "tx-1",
      accountId: WALLET,
      amount: 25,
      currencyId: 29,
      transactionTypeId: 10,
      status: "completed",
    }
    const ok = ibexUsdtSendProvider({ getTransaction: async () => transaction })
    expect(await ok.read(send)).toEqual({
      kind: "found",
      transactionId: "tx-1",
      status: "completed",
    })
    // A webhook or send-initiate envelope cannot stand in for authoritative GET.
    const envelope = ibexUsdtSendProvider({
      getTransaction: async () => ({ transaction }),
    })
    expect(await envelope.read(send)).toEqual({ kind: "unavailable" })
    const absent = ibexUsdtSendProvider({ getTransaction: async () => undefined })
    expect(await absent.read(send)).toEqual({ kind: "not_found" })
    const down = ibexUsdtSendProvider({
      getTransaction: async () => {
        throw new Error("503")
      },
    })
    expect(await down.read(send)).toEqual({ kind: "unavailable" })
    const odd = ibexUsdtSendProvider({
      getTransaction: async () => ({ id: "tx-1", status: "refunded" }),
    })
    expect(await odd.read(send)).toEqual({ kind: "unavailable" })
    expect(await ok.read({ ...send, providerTransactionId: undefined })).toEqual({
      kind: "not_found",
    })
  })
})

/** Submit answers only when told; read needs the provider id, as IBEX's does. */
function slowProvider() {
  let answer: (o: SubmitOutcome) => void = () => undefined
  const provider: UsdtSendProvider = {
    ...simulatedUsdtSendProvider({ debitedMicro: async () => 0n }),
    submit: () => new Promise<SubmitOutcome>((resolve) => (answer = resolve)),
    read: async (s): Promise<ReadOutcome> =>
      s.providerTransactionId
        ? { kind: "found", transactionId: s.providerTransactionId, status: "pending" }
        : { kind: "not_found" },
  }
  return { provider, answer: (o: SubmitOutcome) => answer(o) }
}

function throwingProvider(): UsdtSendProvider {
  const sim = simulatedUsdtSendProvider({ debitedMicro: async () => 0n })
  return {
    ...sim,
    submit: async (): Promise<SubmitOutcome> => {
      throw new Error("socket hang up")
    },
    read: async (): Promise<ReadOutcome> => ({ kind: "unavailable" }),
  }
}
