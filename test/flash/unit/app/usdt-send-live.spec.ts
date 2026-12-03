import { createHash } from "crypto"

import {
  MAINNET_GENESIS_HASH,
  TRANSFER_TOPIC,
  USDT_CONTRACT,
} from "@app/pos-usdt-checkout/ethereum-detector"
import {
  ChainVerifier,
  ethereumRecipientVerifier,
  MAINNET_CHECKPOINT,
} from "@app/usdt-send/chain-proof"
import {
  asUsdtSendService,
  FAILED_CONFIRM_MS,
  INVOICE_GRACE_MS,
  LIVE_OPEN_STATUSES,
  LIVE_STALE_MS,
  liveFundedOpen,
  livePilotMovesMoney,
  SingleTestPermit,
  RECOVERY_MAX_DETAILS,
  RECOVERY_PAGE_SIZE,
  RECOVERY_PAGES,
  RECOVERY_POLL_MS,
  LiveIbexPort,
  LivePilotPolicy,
  LiveSendStore,
  ProductionPilot,
  productionMovesMoney,
  storedApprovalMatches,
  usdtLiveSendService,
} from "@app/usdt-send/live-send"
import {
  usdtSendLiveWorker,
  WORKER_CADENCE_MS,
  WORKER_LEASE_MS,
} from "@app/usdt-send/live-worker"
import {
  presentQuote,
  presentSend,
  PUBLIC_USDT_SEND_STATUSES,
  publicStatus,
  Quote,
  Send,
  UsdtSendError,
} from "@app/usdt-send/send"
import {
  ceilDecimal,
  ceilToCent,
  ibexDecimalUsdt,
  MAX_FEE_BODY_BYTES,
  readIbexFeeEstimate,
  FUNDED_STAGE_APPROVAL,
  fundedEvidenceOpen,
  identifyDispatch,
  readInvoiceBeforePay,
  selectDispatchCandidates,
  IBEX_FEE_ESTIMATE_CONTRACT,
  LIVE_EVIDENCE,
  liveApprovalDigest,
  missingEvidence,
  parseProviderDecimal,
  priceLiveQuote,
  readHubCryptoSendSignal,
  readInternalCredit,
  readInternalDebit,
  readInvoiceState,
  SINGLE_TEST_PERMIT_ASSUMPTIONS,
  PRODUCTION_INVOICE_EXACTNESS_ACCEPTANCE,
  productionPilotDigest,
} from "@domain/usdt-send/live"
import { resolveLivePilot } from "@services/usdt-send/live-config"
import { productionAdmitted } from "@app/usdt-send/production-admission"
import {
  resolveProductionRecovery,
  resolveProductionUsdtSend,
} from "@services/usdt-send/production-config"

jest.mock("@services/ibex/client", () => ({ __esModule: true, default: {} }))

// ---------------------------------------------------------------------------
// In-memory store with the Mongo store's uniqueness and compare-and-set rules.

const getPath = (o: Record<string, unknown>, path: string): unknown =>
  path
    .split(".")
    .reduce<unknown>(
      (v, k) =>
        v && typeof v === "object" ? (v as Record<string, unknown>)[k] : undefined,
      o,
    )
const setPath = (o: Record<string, unknown>, path: string, value: unknown) => {
  const keys = path.split(".")
  let cur = o
  for (const k of keys.slice(0, -1)) {
    if (!cur[k] || typeof cur[k] !== "object") cur[k] = {}
    cur = cur[k] as Record<string, unknown>
  }
  cur[keys[keys.length - 1]] = value
}
const clone = <T>(v: T): T => structuredClone(v)

function memoryLiveStore() {
  const quotes = new Map<string, Quote>()
  const sends = new Map<string, Send>()
  const daily = new Map<string, bigint>()
  const unique = (s: Send, o: Send) =>
    (o.accountId === s.accountId && o.idempotencyKey === s.idempotencyKey) ||
    o.quoteId === s.quoteId ||
    (!!s.live && o.live?.sendInfoId === s.live.sendInfoId) ||
    (!!s.live?.approvalDigest && o.live?.approvalDigest === s.live.approvalDigest)
  // Mirrors the unique partial index on live.openLock (strings only).
  const lockClash = (s: Send, o: Send) =>
    typeof s.live?.openLock === "string" && o.live?.openLock === s.live.openLock
  const store: LiveSendStore & { sends: Map<string, Send>; failNextUpdate?: boolean } = {
    sends,
    async findOpenTransfer(lock) {
      for (const o of sends.values()) if (o.live?.openLock === lock) return clone(o)
      return null
    },
    async insertQuote(q) {
      for (const o of quotes.values())
        if (o.live && q.live && o.live.sendInfoId === q.live.sendInfoId)
          throw new Error("duplicate send info")
      quotes.set(q.id, clone(q))
    },
    async getQuote(accountId, id) {
      const q = quotes.get(id)
      return q && q.accountId === accountId ? clone(q) : null
    },
    async insertSend(s) {
      await Promise.resolve()
      for (const o of sends.values()) if (unique(s, o)) return "duplicate"
      for (const o of sends.values()) if (lockClash(s, o)) return "open_transfer"
      sends.set(s.id, clone(s))
      return "inserted"
    },
    async findSendByKey(accountId, key) {
      for (const o of sends.values())
        if (o.accountId === accountId && o.idempotencyKey === key) return clone(o)
      return null
    },
    async findSendByQuote(quoteId) {
      for (const o of sends.values()) if (o.quoteId === quoteId) return clone(o)
      return null
    },
    async findSendBySendInfo(sendInfoId) {
      for (const o of sends.values())
        if (o.live?.sendInfoId === sendInfoId) return clone(o)
      return null
    },
    async hasSendToAddress(address) {
      for (const o of sends.values())
        if (!o.simulated && o.address === address.toLowerCase()) return true
      return false
    },
    async getSend(accountId, id) {
      const s = sends.get(id)
      return s && s.accountId === accountId ? clone(s) : null
    },
    async listSends(accountId, simulated, limit) {
      return [...sends.values()]
        .filter((s) => s.accountId === accountId && s.simulated === simulated)
        .slice(0, limit)
        .map(clone)
    },
    async update(id, guard, set, evidence) {
      await Promise.resolve()
      if (store.failNextUpdate) {
        store.failNextUpdate = false
        throw new Error("store down")
      }
      const s = sends.get(id)
      if (!s || !guard.from.includes(s.status)) return null
      const rec = s as unknown as Record<string, unknown>
      for (const p of guard.absent ?? []) if (getPath(rec, p) != null) return null
      for (const [p, v] of Object.entries(guard.equals ?? {}))
        if (getPath(rec, p) !== v) return null
      if (typeof set.providerTransactionId === "string")
        for (const o of sends.values())
          if (o.id !== id && o.providerTransactionId === set.providerTransactionId)
            return null
      for (const [p, v] of Object.entries(set)) setPath(rec, p, clone(v))
      if (evidence?.length) {
        s.live = s.live ?? ({} as NonNullable<Send["live"]>)
        s.live.evidence = [...(s.live.evidence ?? []), ...clone(evidence)]
      }
      return clone(s)
    },
    async touch(id, at) {
      const s = sends.get(id)
      if (s) s.checkedAt = at
    },
    async reserveDaily(day, micro, cap) {
      const used = daily.get(day) ?? 0n
      if (used + micro > cap) return false
      daily.set(day, used + micro)
      return true
    },
    // Mirrors mongoLiveUsdtSendStore.claimDue: one atomic lease per record.
    async claimDue({ now, lease, leaseMs, dueBefore, limit }) {
      await Promise.resolve()
      const at = (d?: Date) => (d ? d.getTime() : -1)
      const due = [...sends.values()]
        .filter(
          (s) =>
            !s.simulated &&
            !!s.live &&
            LIVE_OPEN_STATUSES.includes(s.status) &&
            at(s.checkedAt) <= dueBefore.getTime() &&
            (!s.live.lease || s.live.lease.until.getTime() < now.getTime()),
        )
        .sort(
          (a, b) =>
            at(a.checkedAt) - at(b.checkedAt) ||
            a.createdAt.getTime() - b.createdAt.getTime(),
        )
        .slice(0, limit)
      for (const s of due)
        s.live!.lease = { id: lease, until: new Date(now.getTime() + leaseMs) }
      return due.map(clone)
    },
    async release(id, lease) {
      const s = sends.get(id)
      if (s?.live?.lease?.id === lease) s.live.lease = null
    },
  }
  return store
}

// ---------------------------------------------------------------------------
// IBEX double: balances, invoices and crypto sends with exact micro amounts.

const ACCOUNT = "acct-1"
const WALLET = "usdt-wallet-1"
const CLEARING = "clearing-test-1"
const ADDRESS = "0x5aaeb6053f3e94c9b9a09f33669435e7ef1beaed"
const OTHER_ADDRESS = "0x" + "1".repeat(40)
const KEY = "11111111-2222-4333-8444-555555555555"
const KEY2 = "66666666-7777-4888-9999-aaaaaaaaaaaa"
const FEE_FIELD = { field: "feeAmount", currencyId: 29 }
const SEND_FEE = { fields: ["networkFee"] as const }
const OPEN = { E1: true, E2: true, E3: true, E4: true, E5: true, E6: true, E7: true }
const TEST_APPROVAL = { approvedBy: "test", approvedOn: "2026-12-02", ref: "unit" }
const bytes = (s: string) => new TextEncoder().encode(s)
const feeBody = (fee: string) => bytes(`{"feeAmount":${fee},"currencyId":29}`)
const chainHash = (i: number) =>
  "0x" + createHash("sha256").update(`eth-${i}`).digest("hex")

type PayMode = "ok" | "lost" | "lost-unpaid" | "drift" | "unavailable"
type Inv = {
  accountId: string
  amountMicro: bigint
  bolt11: string
  stateId: 0 | 1
  expiry: Date
  creditTxId?: string
  /** The issuer's invoice transaction (AddInvoice 201 id). */
  invoiceTxId: string
}

function fakeIbex(now: () => Date) {
  let n = 0
  const balances = new Map<string, bigint>([
    [WALLET, 100_000_000n],
    [CLEARING, 50_000_000n],
  ])
  const invoices = new Map<string, Inv>()
  const txs = new Map<string, Record<string, unknown>>()
  const debitsByHash = new Map<string, string>()
  const cryptoSends = new Map<string, Record<string, unknown>>()
  const calls = {
    sendInfo: [] as string[],
    fee: [] as { sendInfoId: string; amountMicro: bigint }[],
    mint: [] as { accountId: string; amountMicro: bigint }[],
    mark: [] as { hash: string; senderWalletId: string; recipientWalletId: string }[],
    pay: [] as { fromAccountId: string; bolt11: string }[],
    sendCrypto: [] as {
      fromAccountId: string
      sendInfoId: string
      amountMicro: bigint
    }[],
    list: [] as { accountId: string; page: number; limit: number }[],
    detail: [] as string[],
  }
  const ctl = {
    payMode: "ok" as PayMode,
    refundPayMode: "ok" as PayMode,
    sendMode: "ok" as "ok" | "lost",
    estimate: feeBody("0.734512") as Uint8Array,
    /** What a completed crypto-send read names about its recipient. */
    recipient: "full" as "full" | "none" | "wrong-address" | "no-address",
    /** A chain hash on a failed read (chain ambiguity). */
    failedWithHash: false,
    invoiceReadable: true,
    markFails: false,
    sendStatus: "pending" as string,
    sendAccount: CLEARING,
    networkFee: 0.91 as unknown,
    /** The mint answers its invoice transaction id. */
    mintTxId: true,
    /** What the issuer's invoice transaction says, when it differs. */
    invoiceTamper: undefined as
      | undefined
      | "amount"
      | "issuer"
      | "currency"
      | "hash"
      | "missing",
    /** Lifetime of minted invoices. */
    invoiceTtlMs: 60_000,
    listUnavailable: false,
  }
  const usdt = (m: bigint) => Number(m) / 1e6
  const hashOf = (i: number) => createHash("sha256").update(`inv-${i}`).digest("hex")

  function settle(inv: Inv, hash: string, from: string, extraDebit = 0n) {
    const debitId = `tx-debit-${++n}`
    const creditId = inv.invoiceTxId
    balances.set(from, (balances.get(from) ?? 0n) - inv.amountMicro - extraDebit)
    balances.set(inv.accountId, (balances.get(inv.accountId) ?? 0n) + inv.amountMicro)
    inv.stateId = 1
    inv.creditTxId = creditId
    const debit = {
      id: debitId,
      accountId: from,
      amount: usdt(inv.amountMicro + extraDebit),
      networkFee: 0,
      currencyId: 29,
      transactionTypeId: 2,
      payment: { hash, statusId: 2 },
    }
    txs.set(debitId, debit)
    debitsByHash.set(hash, debitId)
    txs.set(creditId, {
      id: creditId,
      accountId: inv.accountId,
      amount: usdt(inv.amountMicro),
      networkFee: 0,
      currencyID: 29,
      transactionTypeId: 1,
      invoice: { hash, bolt11: inv.bolt11, stateId: 1 },
    })
    return debit
  }

  const port: LiveIbexPort = {
    async createSendInfo({ name }) {
      calls.sendInfo.push(name)
      return { id: `si-${++n}` }
    },
    async feeEstimate(a) {
      calls.fee.push(a)
      return ctl.estimate
    },
    async balanceMicro(accountId) {
      return balances.get(accountId) ?? 0n
    },
    async mintInvoice({ accountId, amountMicro }) {
      calls.mint.push({ accountId, amountMicro })
      const i = ++n
      const hash = hashOf(i)
      const bolt11 = `lnbc${i}x${hash.slice(0, 24)}`
      const invoiceTxId = `tx-inv-${i}`
      invoices.set(hash, {
        accountId,
        amountMicro,
        bolt11,
        stateId: 0,
        expiry: new Date(now().getTime() + ctl.invoiceTtlMs),
        invoiceTxId,
      })
      const t = ctl.invoiceTamper
      if (t !== "missing")
        txs.set(invoiceTxId, {
          id: invoiceTxId,
          accountId: t === "issuer" ? "someone-else" : accountId,
          amount: usdt(amountMicro + (t === "amount" ? 10_000n : 0n)),
          networkFee: 0,
          currencyID: t === "currency" ? 3 : 29,
          transactionTypeId: 1,
          invoice: {
            hash: t === "hash" ? hashOf(999) : hash,
            bolt11,
            stateId: 0,
          },
        })
      return { hash, bolt11, ...(ctl.mintTxId ? { transactionId: invoiceTxId } : {}) }
    },
    async markInternal(m) {
      if (ctl.markFails) return new Error("marker write failed")
      calls.mark.push(m)
      return true
    },
    async payInvoice({ fromAccountId, bolt11 }) {
      calls.pay.push({ fromAccountId, bolt11 })
      const entry = [...invoices.entries()].find(([, v]) => v.bolt11 === bolt11)
      if (!entry) throw new Error("no invoice")
      const [hash, inv] = entry
      const mode = fromAccountId === CLEARING ? ctl.refundPayMode : ctl.payMode
      if (inv.stateId === 1) throw new Error("already paid") // E4
      if (mode === "lost-unpaid" || mode === "unavailable") throw new Error("timeout")
      const debit = settle(inv, hash, fromAccountId, mode === "drift" ? 1_200n : 0n)
      if (mode === "lost") throw new Error("timeout")
      return { transaction: debit }
    },
    async invoiceFromHash(hash) {
      if (!ctl.invoiceReadable) throw new Error("unavailable")
      const inv = invoices.get(hash)
      if (!inv) return null
      return {
        hash,
        bolt11: inv.bolt11,
        stateId: inv.stateId,
        state: { id: inv.stateId },
        expiryDateUtc: inv.expiry.toISOString(),
        ...(inv.creditTxId ? { transactionId: inv.creditTxId } : {}),
      }
    },
    async transactionDetails(id) {
      return txs.get(id) ?? null
    },
    async findPayerDebit({ hash }) {
      const id = debitsByHash.get(hash)
      return id ? (txs.get(id) ?? null) : null
    },
    async sendCrypto({ fromAccountId, sendInfoId, amountMicro }) {
      calls.sendCrypto.push({ fromAccountId, sendInfoId, amountMicro })
      const id = `cs-${++n}`
      cryptoSends.set(id, { id, sendInfoId, amountMicro, createdAt: now() })
      balances.set(fromAccountId, (balances.get(fromAccountId) ?? 0n) - amountMicro)
      if (ctl.sendMode === "lost") return { kind: "unknown", detail: "timeout" }
      return { kind: "accepted", transactionId: id }
    },
    // The documented list row only: no send-info, no status.
    async listAccountTransactions(a) {
      calls.list.push(a)
      if (ctl.listUnavailable) throw new Error("timeout")
      const rows = [...cryptoSends.values()].reverse().map((s) => ({
        id: s.id,
        createdAt: (s.createdAt as Date).toISOString(),
        accountId: ctl.sendAccount,
        amount: usdt(s.amountMicro as bigint),
        networkFee: 0,
        currencyId: 29,
        transactionTypeId: 10,
      }))
      return rows.slice(a.page * a.limit, (a.page + 1) * a.limit)
    },
    async getCryptoSendTransaction(id) {
      calls.detail.push(id)
      const s = cryptoSends.get(id)
      if (!s) return undefined
      const withHash =
        (ctl.sendStatus === "completed" && ctl.recipient !== "none") ||
        (ctl.sendStatus === "failed" && ctl.failedWithHash)
      return {
        id,
        transactionTypeId: 10,
        accountId: ctl.sendAccount,
        currencyId: 29,
        amount: usdt(s.amountMicro as bigint),
        status: ctl.sendStatus,
        networkFee: ctl.networkFee,
        ...(ctl.recipient === "none"
          ? {}
          : {
              sendInfo: {
                id: s.sendInfoId,
                ...(ctl.recipient === "no-address"
                  ? {}
                  : {
                      data: {
                        address:
                          ctl.recipient === "wrong-address" ? OTHER_ADDRESS : ADDRESS,
                      },
                    }),
              },
            }),
        ...(withHash
          ? { crypto: { networkTransactionId: chainHash(Number(id.slice(3))) } }
          : {}),
      }
    },
  }
  return { port, ctl, calls, balances, cryptoSends, txs }
}

// ---------------------------------------------------------------------------

function policy(over: Partial<LivePilotPolicy> = {}): LivePilotPolicy {
  return {
    stage: "funded",
    evidence: OPEN,
    fundedApproval: TEST_APPROVAL,
    clearingAccountId: CLEARING,
    marginMicro: 250_000n,
    minMicro: 1_000_000n,
    maxTotalMicro: 25_000_000n,
    dailyMaxMicro: 60_000_000n,
    clearingFloatMinMicro: 5_000_000n,
    accounts: new Set([ACCOUNT]),
    wallets: new Set([WALLET]),
    destinations: new Set([ADDRESS]),
    approvedDigests: new Set<string>(),
    killed: false,
    ...over,
  }
}

// Exactly what resolveLivePilot gives quote-only: no clearing, float or approvals.
const QUOTE_ONLY: Partial<LivePilotPolicy> = {
  stage: "quote-only",
  evidence: LIVE_EVIDENCE,
  fundedApproval: null,
  clearingAccountId: undefined,
  clearingFloatMinMicro: undefined,
}

function setup(
  over: Partial<LivePilotPolicy> = {},
  opts: {
    contracts?: boolean
    chain?: ChainVerifier | null
    deps?: Partial<Parameters<typeof usdtLiveSendService>[0]>
  } = {},
) {
  // Default: a chain that confirms the approved address only (the verifier
  // itself is covered against synthetic receipts below).
  const chainCalls: Parameters<ChainVerifier>[0][] = []
  const chain: ChainVerifier | undefined =
    opts.chain === null
      ? undefined
      : (opts.chain ??
        (async (e) => {
          chainCalls.push(e)
          return e.address === ADDRESS
            ? {
                ok: true,
                blockNumber: "0x10",
                blockHash: chainHash(0),
                finalized: "0x20",
              }
            : { ok: false, reason: "amount_mismatch" }
        }))
  let t = Date.parse("2026-12-02T12:00:00Z")
  const now = () => new Date(t)
  const advance = (ms: number) => (t += ms)
  const store = memoryLiveStore()
  const ibex = fakeIbex(now)
  const pol = policy(over)
  const reports: { event: string; data: Record<string, unknown> }[] = []
  const authorize = jest.fn(async () => undefined)
  const limit = jest.fn(async () => undefined)
  let n = 0
  const make = () =>
    usdtLiveSendService({
      store,
      ibex: ibex.port,
      policy: pol,
      usdtWalletOf: async (a) => (a === ACCOUNT ? WALLET : undefined),
      limit,
      authorize,
      now,
      newId: () => `id-${++n}`,
      report: (event, data) => reports.push({ event, data }),
      contracts:
        opts.contracts === false
          ? { feeEstimate: null, sendFee: null }
          : { feeEstimate: FEE_FIELD, sendFee: SEND_FEE },
      chain,
      ...opts.deps,
    })
  const svc = make()
  const events = () => reports.map((r) => r.event)
  return {
    svc,
    make,
    store,
    ibex,
    pol,
    now,
    advance,
    reports,
    events,
    authorize,
    limit,
    chainCalls,
  }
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

/** Quote, approve that exact transfer, submit. */
async function approvedSend(env: ReturnType<typeof setup>, amount = "7.37", key = KEY) {
  const q = await env.svc.createQuote(ACCOUNT, {
    walletId: WALLET,
    address: ADDRESS,
    amount,
  })
  env.pol.approvedDigests.add(q.live!.approvalDigest!)
  return { q, s: await env.svc.submit(ACCOUNT, { quoteId: q.id, idempotencyKey: key }) }
}

// ===========================================================================
describe("live pilot pricing and evidence readers (pure)", () => {
  it("prices fee as IBEX estimate plus margin, rounded up to a whole cent", () => {
    expect(ceilToCent(1n)).toBe(10_000n)
    expect(ceilToCent(10_000n)).toBe(10_000n)
    const p = priceLiveQuote({
      amountMicro: 7_370_000n,
      estimate: parseProviderDecimal("0.734512")!,
      marginMicro: 250_000n,
    })
    expect(p).toEqual({
      amountMicro: 7_370_000n,
      estimateMicro: 734_512n,
      marginMicro: 250_000n,
      feeMicro: 990_000n,
      totalMicro: 8_360_000n,
    })
    expect(
      priceLiveQuote({
        amountMicro: 7_375_000n,
        estimate: parseProviderDecimal("0")!,
        marginMicro: 0n,
      }),
    ).toBe("INVALID_AMOUNT")
  })

  it("keeps funded evidence closed in code; E2 alone is open", () => {
    expect(fundedEvidenceOpen(LIVE_EVIDENCE)).toBe(false)
    expect(missingEvidence(LIVE_EVIDENCE)).toEqual(["E1", "E3", "E4", "E5", "E6", "E7"])
    expect(FUNDED_STAGE_APPROVAL).toBeNull()
    expect(IBEX_FEE_ESTIMATE_CONTRACT).toEqual({ field: "feeAmount", currencyId: 29 })
    expect(fundedEvidenceOpen(OPEN)).toBe(true)
  })

  it("binds the approval digest to every term of the transfer", () => {
    const base = {
      accountId: ACCOUNT,
      walletId: WALLET,
      address: ADDRESS,
      amountMicro: "7370000",
      totalMicro: "8360000",
      clearingAccountId: CLEARING,
    }
    const d = liveApprovalDigest(base)
    expect(d).toMatch(/^[0-9a-f]{64}$/)
    expect(
      liveApprovalDigest({ ...base, address: ADDRESS.toUpperCase().replace("0X", "0x") }),
    ).toBe(d)
    for (const k of Object.keys(base) as (keyof typeof base)[])
      expect(liveApprovalDigest({ ...base, [k]: base[k] + "1" })).not.toBe(d)
  })

  it("reads internal debit and credit only on exact USDT amounts and explicit zero fee", () => {
    const debit = {
      id: "d1",
      accountId: WALLET,
      amount: 8.36,
      networkFee: 0,
      currencyId: 29,
    }
    const exp = { accountId: WALLET, amountMicro: 8_360_000n }
    expect(readInternalDebit(debit, exp)).toEqual({ ok: true, transactionId: "d1" })
    for (const bad of [
      { amount: 8.3612 },
      { networkFee: undefined },
      { networkFee: 0.01 },
      { currencyId: 3 },
      { accountId: CLEARING },
      { onChainSendFee: 1 },
    ])
      expect(readInternalDebit({ ...debit, ...bad }, exp).ok).toBe(false)
    const hash = "a".repeat(64)
    const credit = {
      id: "c1",
      accountId: CLEARING,
      amount: 8.36,
      currencyID: 29,
      transactionTypeId: 1,
      invoice: { hash, stateId: 1 },
    }
    const cexp = {
      transactionId: "c1",
      accountId: CLEARING,
      hash,
      amountMicro: 8_360_000n,
    }
    expect(readInternalCredit(credit, cexp).ok).toBe(true)
    expect(
      readInternalCredit({ ...credit, invoice: { hash, stateId: 0 } }, cexp).ok,
    ).toBe(false)
    expect(readInternalCredit({ ...credit, amount: 8.37 }, cexp).ok).toBe(false)
  })

  it("decides an unpaid invoice only from its own open state past expiry", () => {
    const hash = "b".repeat(64)
    const base = {
      hash,
      bolt11: "lnbc1",
      stateId: 0,
      expiryDateUtc: "2026-12-02T12:01:00Z",
    }
    const at = (iso: string) => ({
      hash,
      bolt11: "lnbc1",
      now: new Date(iso),
      graceMs: INVOICE_GRACE_MS,
    })
    expect(readInvoiceState(base, at("2026-12-02T12:00:30Z")).state).toBe("open")
    expect(readInvoiceState(base, at("2026-12-02T13:00:00Z")).state).toBe(
      "expired_unpaid",
    )
    expect(
      readInvoiceState({ ...base, stateId: 2 }, at("2026-12-02T13:00:00Z")).state,
    ).toBe("unreadable")
    expect(
      readInvoiceState(
        { ...base, stateId: 1, state: { id: 0 } },
        at("2026-12-02T13:00:00Z"),
      ).state,
    ).toBe("unreadable")
  })

  it("reads a signed type-10 hub event as a trigger only", () => {
    const body = {
      event: "Transactions",
      transaction: { id: "cs-1", transactionTypeId: 10 },
      sendInfo: { id: "si-1" },
    }
    expect(readHubCryptoSendSignal(body)).toEqual({
      kind: "signal",
      transactionId: "cs-1",
      sendInfoId: "si-1",
      facts: { sendInfoId: "si-1" },
    })
    const hash = chainHash(1)
    expect(
      readHubCryptoSendSignal({
        ...body,
        sendInfo: {
          id: "si-1",
          data: { address: ADDRESS.toUpperCase().replace("0X", "0x") },
        },
        transaction: { ...body.transaction, crypto: { networkTransactionId: hash } },
      }),
    ).toMatchObject({
      kind: "signal",
      facts: { sendInfoId: "si-1", address: ADDRESS, networkTransactionId: hash },
    })
    expect(
      readHubCryptoSendSignal({
        ...body,
        crypto: { networkTransactionId: chainHash(2) },
        transaction: { ...body.transaction, crypto: { networkTransactionId: hash } },
      }).kind,
    ).toBe("reject")
    expect(
      readHubCryptoSendSignal({
        ...body,
        transaction: { ...body.transaction, sendInfo: { id: "si-2" } },
      }).kind,
    ).toBe("reject")
    expect(
      readHubCryptoSendSignal({ ...body, transaction: { id: "x", transactionTypeId: 9 } })
        .kind,
    ).toBe("ignore")
  })
})

// ===========================================================================
describe("live pilot configuration", () => {
  // The real TEST deployment: IBEX sandbox, Bitcoin NETWORK=mainnet.
  const SANDBOX = Object.freeze({ ibexEnvironment: "sandbox" })
  const env = {
    USDT_SEND_MODE: "test-pilot",
    USDT_SEND_LIVE_ENVIRONMENT: "test",
    NETWORK: "mainnet",
    USDT_SEND_LIVE_STAGE: "quote-only",
    USDT_SEND_LIVE_ACCOUNTS: ACCOUNT,
    USDT_SEND_LIVE_WALLETS: WALLET,
    USDT_SEND_LIVE_DESTINATIONS: ADDRESS,
    USDT_SEND_LIVE_MARGIN: "0.25",
    USDT_SEND_LIVE_MAX_TOTAL: "25",
    USDT_SEND_LIVE_DAILY_MAX: "60",
  }
  const fundedEnv = {
    ...env,
    USDT_SEND_LIVE_STAGE: "funded",
    USDT_SEND_CLEARING_ACCOUNT_ID: CLEARING,
    USDT_SEND_LIVE_CLEARING_FLOAT_MIN: "5",
  }

  it("resolves quote-only on the TEST deployment with no clearing account, float or approvals", () => {
    const p = resolveLivePilot(env, SANDBOX)
    expect(p).not.toBeNull()
    expect(p!.stage).toBe("quote-only")
    expect(p!.evidence).toEqual(LIVE_EVIDENCE)
    expect(p!.marginMicro).toBe(250_000n)
    expect(p!.clearingAccountId).toBeUndefined()
    expect(p!.clearingFloatMinMicro).toBeUndefined()
    expect(p!.approvedDigests.size).toBe(0)
    expect(liveFundedOpen(p!)).toBe(false)
  })

  it("quote-only ignores funded-only settings instead of trusting them", () => {
    const p = resolveLivePilot(
      {
        ...fundedEnv,
        USDT_SEND_LIVE_STAGE: "quote-only",
        USDT_SEND_LIVE_APPROVED_DIGESTS: "a".repeat(64),
      },
      SANDBOX,
    )
    expect(p!.clearingAccountId).toBeUndefined()
    expect(p!.approvedDigests.size).toBe(0)
  })

  it("a funded stage starts read-only while code gates and the executive approval are closed", () => {
    const p = resolveLivePilot(fundedEnv, SANDBOX)
    expect(p!.stage).toBe("funded")
    expect(p!.clearingAccountId).toBe(CLEARING)
    expect(liveFundedOpen(p!)).toBe(false)
    expect(liveFundedOpen({ ...p!, evidence: OPEN })).toBe(false) // no executive approval
    expect(liveFundedOpen({ ...p!, fundedApproval: TEST_APPROVAL })).toBe(false)
    expect(liveFundedOpen({ ...p!, evidence: OPEN, fundedApproval: TEST_APPROVAL })).toBe(
      true,
    )
  })

  it.each([
    [{ ibexEnvironment: "production" }],
    [{ ibexEnvironment: undefined }],
    [{ ibexEnvironment: "SANDBOX" }],
  ])("never resolves on IBEX environment %p", (runtime) => {
    expect(resolveLivePilot(env, runtime)).toBeNull()
    expect(resolveLivePilot(fundedEnv, runtime)).toBeNull()
  })

  it.each([
    { USDT_SEND_LIVE_ENVIRONMENT: "production" },
    { USDT_SEND_LIVE_ENVIRONMENT: undefined },
    { USDT_SEND_LIVE_ACCOUNTS: "" },
    { USDT_SEND_LIVE_WALLETS: "" },
    { USDT_SEND_LIVE_DESTINATIONS: "0x123" },
    { USDT_SEND_LIVE_DESTINATIONS: "" },
    { USDT_SEND_LIVE_MARGIN: "0.001" },
    { USDT_SEND_LIVE_MAX_TOTAL: "" },
    { USDT_SEND_LIVE_MAX_TOTAL: "101" },
    { USDT_SEND_LIVE_STAGE: "anything" },
    { USDT_SEND_MODE: "live" },
  ])("refuses an incomplete or production configuration %p", (over) => {
    expect(resolveLivePilot({ ...env, ...over }, SANDBOX)).toBeNull()
  })

  it.each([
    { USDT_SEND_CLEARING_ACCOUNT_ID: "" },
    { USDT_SEND_CLEARING_ACCOUNT_ID: WALLET },
    { USDT_SEND_CLEARING_ACCOUNT_ID: ACCOUNT },
    { USDT_SEND_LIVE_CLEARING_FLOAT_MIN: undefined },
  ])("funded needs a dedicated clearing account and float %p", (over) => {
    expect(resolveLivePilot({ ...fundedEnv, ...over }, SANDBOX)).toBeNull()
  })

  it("treats the kill switch and approvals as configuration, nothing else", () => {
    const p = resolveLivePilot(
      {
        ...fundedEnv,
        USDT_SEND_LIVE_KILL: "1",
        USDT_SEND_LIVE_APPROVED_DIGESTS: `${"a".repeat(64)}, nonsense`,
      },
      SANDBOX,
    )
    expect(p!.killed).toBe(true)
    expect([...p!.approvedDigests]).toEqual(["a".repeat(64)])
  })
})

// ===========================================================================
describe("live pilot gates before any money moves", () => {
  it("quote-only stage: quotes with the priced fee, refuses submit, moves nothing", async () => {
    const env = setup(QUOTE_ONLY)
    const cap = await env.svc.capability(ACCOUNT)
    expect(cap).toMatchObject({
      mode: "LIVE",
      simulated: false,
      unavailableReason: "QUOTE_ONLY",
    })
    const q = await env.svc.createQuote(ACCOUNT, {
      walletId: WALLET,
      address: ADDRESS,
      amount: "7.37",
    })
    expect([q.amountMicro, q.feeMicro, q.totalMicro]).toEqual([
      "7370000",
      "990000",
      "8360000",
    ])
    expect(q.live).toMatchObject({
      stage: "quote-only",
      estimateMicro: "734512",
      estimateText: "0.734512",
      marginMicro: "250000",
    })
    expect(q.live!.clearingAccountId).toBeUndefined()
    expect(q.live!.approvalDigest).toBeUndefined()
    expect(env.ibex.calls.sendInfo).toEqual([`flash-usdt-send-${q.id}`])
    expect(env.ibex.calls.fee).toEqual([
      { sendInfoId: q.live!.sendInfoId, amountMicro: 7_370_000n },
    ])
    expect(
      await code(env.svc.submit(ACCOUNT, { quoteId: q.id, idempotencyKey: KEY })),
    ).toBe("UNAVAILABLE")
    expect(env.ibex.calls.mint).toEqual([])
    expect(env.ibex.calls.pay).toEqual([])
    expect(env.store.sends.size).toBe(0)
  })

  it("funded stage with evidence closed stays locked and its quotes are previews", async () => {
    const env = setup({ evidence: LIVE_EVIDENCE })
    expect((await env.svc.capability(ACCOUNT)).unavailableReason).toBe(
      "PROVIDER_CONTRACT_UNVERIFIED",
    )
    const q = await env.svc.createQuote(ACCOUNT, {
      walletId: WALLET,
      address: ADDRESS,
      amount: "2",
    })
    expect(q.live).toMatchObject({ stage: "quote-only" })
    expect(q.live!.approvalDigest).toBeUndefined()
    expect(
      await code(env.svc.submit(ACCOUNT, { quoteId: q.id, idempotencyKey: KEY })),
    ).toBe("UNAVAILABLE")
    expect(env.ibex.calls.pay).toEqual([])
  })

  it("funded stage without the executive approval in code stays locked", async () => {
    const env = setup({ fundedApproval: null })
    expect((await env.svc.capability(ACCOUNT)).unavailableReason).toBe(
      "PROVIDER_CONTRACT_UNVERIFIED",
    )
    const q = await env.svc.createQuote(ACCOUNT, {
      walletId: WALLET,
      address: ADDRESS,
      amount: "2",
    })
    expect(
      await code(env.svc.submit(ACCOUNT, { quoteId: q.id, idempotencyKey: KEY })),
    ).toBe("UNAVAILABLE")
    expect(env.reports.find((r) => r.event === "funded_locked")?.data).toMatchObject({
      executiveApproval: false,
    })
    expect(env.ibex.calls.mint).toEqual([])
  })

  it("with the code contract unset, refuses to quote and records the raw estimate", async () => {
    const env = setup(QUOTE_ONLY, { contracts: false })
    expect(
      await code(
        env.svc.createQuote(ACCOUNT, { walletId: WALLET, address: ADDRESS, amount: "2" }),
      ),
    ).toBe("FEE_QUOTE_UNAVAILABLE")
    const r = env.reports.find((x) => x.event === "fee_estimate_unrecognized")
    expect(r?.data).toMatchObject({ reason: "contract_unverified" })
    expect(r?.data.sha256).toBe(
      createHash("sha256").update(env.ibex.ctl.estimate).digest("hex"),
    )
    expect(r?.data.body).toBe('{"feeAmount":0.734512,"currencyId":29}')
  })

  it.each([
    ["account", { accounts: new Set<string>() }],
    ["wallet", { wallets: new Set<string>() }],
    ["kill switch", { killed: true }],
  ])("refuses an unlisted %s", async (_n, over) => {
    const env = setup(over as Partial<LivePilotPolicy>)
    expect((await env.svc.capability(ACCOUNT)).mode).toBe("UNAVAILABLE")
    expect(
      await code(
        env.svc.createQuote(ACCOUNT, { walletId: WALLET, address: ADDRESS, amount: "2" }),
      ),
    ).toBe("UNAVAILABLE")
    expect(env.ibex.calls.sendInfo).toEqual([])
  })

  it("refuses an unlisted destination, odd cents, and totals above the cap", async () => {
    const env = setup()
    const q = (address: string, amount: string) =>
      code(env.svc.createQuote(ACCOUNT, { walletId: WALLET, address, amount }))
    expect(await q(OTHER_ADDRESS, "2")).toBe("UNAVAILABLE")
    expect(await q(ADDRESS, "2.005")).toBe("INVALID_AMOUNT")
    expect(await q(ADDRESS, "0.99")).toBe("BELOW_MINIMUM")
    expect(await q(ADDRESS, "24.50")).toBe("ABOVE_MAXIMUM") // 24.50 + 0.99 > 25
    expect(env.ibex.calls.sendInfo.length).toBe(1) // only the capped one reached IBEX
  })

  it("requires the owner's approval of the exact transfer, once", async () => {
    const env = setup()
    const q = await env.svc.createQuote(ACCOUNT, {
      walletId: WALLET,
      address: ADDRESS,
      amount: "2",
    })
    expect(
      await code(env.svc.submit(ACCOUNT, { quoteId: q.id, idempotencyKey: KEY })),
    ).toBe("UNAVAILABLE")
    expect(env.events()).toContain("approval_missing")
    expect(env.store.sends.size).toBe(0)
    env.pol.approvedDigests.add(q.live!.approvalDigest!)
    const s = await env.svc.submit(ACCOUNT, { quoteId: q.id, idempotencyKey: KEY })
    expect(s.status).toBe("PENDING")
    // Same exact terms on a new quote while the first is open: refused by the
    // open-transfer lock.
    const q2 = await env.svc.createQuote(ACCOUNT, {
      walletId: WALLET,
      address: ADDRESS,
      amount: "2",
    })
    expect(q2.live!.approvalDigest).toBe(q.live!.approvalDigest!)
    expect(
      await code(env.svc.submit(ACCOUNT, { quoteId: q2.id, idempotencyKey: KEY2 })),
    ).toBe("TRANSFER_IN_PROGRESS")
    // Once the first is final, the same approval is still spent.
    env.ibex.ctl.sendStatus = "completed"
    env.advance(5_000)
    expect((await env.svc.advance(ACCOUNT, s.id)).status).toBe("COMPLETED")
    const q3 = await env.svc.createQuote(ACCOUNT, {
      walletId: WALLET,
      address: ADDRESS,
      amount: "2",
    })
    expect(
      await code(env.svc.submit(ACCOUNT, { quoteId: q3.id, idempotencyKey: KEY2 })),
    ).toBe("UNAVAILABLE")
    expect(env.ibex.calls.pay.length).toBe(1)
  })

  it("refuses over the daily cap and on a send-guard refusal before collection", async () => {
    const env = setup({ dailyMaxMicro: 5_000_000n })
    expect(await code(approvedSend(env, "7.37"))).toBe("ABOVE_MAXIMUM")
    const env2 = setup()
    env2.authorize.mockRejectedValueOnce(new UsdtSendError("ABOVE_MAXIMUM"))
    expect(await code(approvedSend(env2))).toBe("ABOVE_MAXIMUM")
    for (const e of [env, env2]) expect(e.ibex.calls.mint).toEqual([])
    expect(env2.authorize).toHaveBeenCalledWith(ACCOUNT, WALLET, 8_360_000n)
  })

  it("refuses an expired quote and a wallet that is the clearing account", async () => {
    const env = setup()
    const q = await env.svc.createQuote(ACCOUNT, {
      walletId: WALLET,
      address: ADDRESS,
      amount: "2",
    })
    env.pol.approvedDigests.add(q.live!.approvalDigest!)
    env.advance(121_000)
    expect(
      await code(env.svc.submit(ACCOUNT, { quoteId: q.id, idempotencyKey: KEY })),
    ).toBe("QUOTE_EXPIRED")
    const env2 = setup({ clearingAccountId: WALLET })
    expect((await env2.svc.capability(ACCOUNT)).mode).toBe("UNAVAILABLE")
  })
})

// ===========================================================================
describe("live pilot: collect exactly T, dispatch exactly A once", () => {
  it("moves the exact amounts and completes only on verified evidence", async () => {
    const env = setup()
    const { q, s } = await approvedSend(env)
    expect(env.ibex.calls.mint).toEqual([
      { accountId: CLEARING, amountMicro: 8_360_000n },
    ])
    expect(env.ibex.calls.mark).toEqual([
      {
        hash: s.live!.collect!.hash,
        senderWalletId: WALLET,
        recipientWalletId: CLEARING,
      },
    ])
    expect(env.ibex.calls.pay).toEqual([
      { fromAccountId: WALLET, bolt11: s.live!.collect!.bolt11 },
    ])
    expect(env.ibex.calls.sendCrypto).toEqual([
      {
        fromAccountId: CLEARING,
        sendInfoId: q.live!.sendInfoId,
        amountMicro: 7_370_000n,
      },
    ])
    expect(env.ibex.balances.get(WALLET)).toBe(100_000_000n - 8_360_000n)
    expect(s.status).toBe("PENDING")
    expect(s.live!.collect).toMatchObject({
      debitTransactionId: expect.any(String),
      creditTransactionId: expect.any(String),
    })
    expect(presentSend(s).status).toBe("PENDING")

    env.ibex.ctl.sendStatus = "completed"
    env.advance(5_000)
    const done = await env.svc.advance(ACCOUNT, s.id)
    expect(done.status).toBe("COMPLETED")
    expect(done.txHash).toMatch(/^0x[0-9a-f]{64}$/)
    expect(done.live!.openLock).toBeNull()
    // Fee audit: quoted fee 0.99, IBEX took 0.91, Flash keeps 0.08.
    expect(done.live).toMatchObject({
      actualFeeMicro: "910000",
      feeVarianceMicro: "80000",
    })
    expect(done.live!.evidence!.map((e) => e.kind)).toEqual(
      expect.arrayContaining([
        "collect_debit",
        "collect_credit",
        "dispatch_accepted",
        "dispatch_readback",
      ]),
    )
    expect(env.ibex.calls.pay.length).toBe(1)
    expect(env.ibex.calls.sendCrypto.length).toBe(1)
  })

  it("records an overrun as negative variance that Flash covers", async () => {
    const env = setup()
    const { s } = await approvedSend(env)
    env.ibex.ctl.sendStatus = "completed"
    env.ibex.ctl.networkFee = 1.5
    env.advance(5_000)
    const done = await env.svc.advance(ACCOUNT, s.id)
    expect(done.live).toMatchObject({
      actualFeeMicro: "1500000",
      feeVarianceMicro: "-510000",
    })
    expect(env.events()).toContain("fee_overrun")
  })

  it("lets one of many concurrent approvals collect and dispatch", async () => {
    const env = setup()
    const q = await env.svc.createQuote(ACCOUNT, {
      walletId: WALLET,
      address: ADDRESS,
      amount: "3",
    })
    env.pol.approvedDigests.add(q.live!.approvalDigest!)
    const results = await Promise.all([
      ...Array.from({ length: 5 }, () =>
        env.svc.submit(ACCOUNT, { quoteId: q.id, idempotencyKey: KEY }),
      ),
      ...Array.from({ length: 3 }, () =>
        env.svc
          .submit(ACCOUNT, { quoteId: q.id, idempotencyKey: KEY2 })
          .catch(() => null),
      ),
    ])
    const ids = new Set(results.filter(Boolean).map((r) => r!.id))
    expect(ids.size).toBe(1)
    expect(env.ibex.calls.mint.length).toBe(1)
    expect(env.ibex.calls.pay.length).toBe(1)
    expect(env.ibex.calls.sendCrypto.length).toBe(1)
  })

  it("answers a repeat approval from the store after a restart", async () => {
    const env = setup()
    const { q, s } = await approvedSend(env)
    const restarted = env.make()
    const again = await restarted.submit(ACCOUNT, { quoteId: q.id, idempotencyKey: KEY })
    expect(again.id).toBe(s.id)
    expect(again.quoteId).toBe(q.id)
    expect(env.ibex.calls.pay.length).toBe(1)
    expect(env.ibex.calls.sendCrypto.length).toBe(1)
  })

  it("fails closed with nothing moved when the internal marker cannot be written", async () => {
    const env = setup()
    env.ibex.ctl.markFails = true
    const { s } = await approvedSend(env)
    expect(s.status).toBe("FAILED")
    expect(s.failureReason).toBe("COLLECT_NOT_STARTED")
    expect(env.ibex.calls.pay).toEqual([])
  })
})

// ===========================================================================
describe("live pilot: lost replies and restarts never resend or refund from absence", () => {
  it("collect reply lost, invoice settled: collects from evidence and dispatches once", async () => {
    const env = setup()
    env.ibex.ctl.payMode = "lost"
    const { s } = await approvedSend(env)
    expect(s.status).toBe("PENDING")
    expect(env.ibex.calls.pay.length).toBe(1)
    expect(env.ibex.calls.sendCrypto.length).toBe(1)
  })

  it("collect reply lost, unpaid past expiry: FAILED, nothing moved, never dispatched", async () => {
    const env = setup()
    env.ibex.ctl.payMode = "lost-unpaid"
    const { s } = await approvedSend(env)
    expect(s.status).toBe("COLLECTING")
    env.advance(60_000 + INVOICE_GRACE_MS + 1)
    const later = await env.make().advance(ACCOUNT, s.id)
    expect(later.status).toBe("FAILED")
    expect(later.failureReason).toBe("COLLECT_UNPAID")
    expect(env.ibex.balances.get(WALLET)).toBe(100_000_000n)
    expect(env.ibex.calls.pay.length).toBe(1)
    expect(env.ibex.calls.sendCrypto).toEqual([])
    expect(env.ibex.calls.mint.length).toBe(1) // no refund leg
  })

  it("collect unreadable: COLLECTING, then UNCERTAIN(collect) when stale; never paid twice", async () => {
    const env = setup()
    env.ibex.ctl.payMode = "unavailable"
    // Readable for the pre-pay check; unreadable from the pay on.
    const realPay = env.ibex.port.payInvoice
    env.ibex.port.payInvoice = async (a) => {
      env.ibex.ctl.invoiceReadable = false
      return realPay(a)
    }
    const { s } = await approvedSend(env)
    expect(s.status).toBe("COLLECTING")
    env.advance(LIVE_STALE_MS + 1)
    const u = await env.make().advance(ACCOUNT, s.id)
    expect(u.status).toBe("UNCERTAIN")
    expect(u.live!.uncertainLeg).toBe("collect")
    expect(presentSend(u).status).toBe("UNCERTAIN")
    // The provider comes back and shows it settled after all.
    env.ibex.ctl.invoiceReadable = true
    const ibexInv = [...env.ibex.calls.mint]
    expect(ibexInv.length).toBe(1)
    env.advance(5_000)
    const v = await env.svc.advance(ACCOUNT, s.id)
    expect(["UNCERTAIN", "FAILED"]).toContain(v.status)
    expect(env.ibex.calls.pay.length).toBe(1)
    expect(env.ibex.calls.sendCrypto).toEqual([])
  })

  it("a debit that is not exactly T (E3 failure) stops before dispatch and alerts", async () => {
    const env = setup()
    env.ibex.ctl.payMode = "drift"
    const { s } = await approvedSend(env)
    expect(s.status).toBe("UNCERTAIN")
    expect(s.live!.uncertainLeg).toBe("collect")
    expect(env.events()).toContain("collect_evidence_mismatch")
    expect(env.ibex.calls.sendCrypto).toEqual([])
  })

  it("crash between mint and pay: FAILED once stale, pay never called", async () => {
    const env2 = setup()
    const quote = await env2.svc.createQuote(ACCOUNT, {
      walletId: WALLET,
      address: ADDRESS,
      amount: "2",
    })
    env2.pol.approvedDigests.add(quote.live!.approvalDigest!)
    // Simulate the crash: the pay compare-and-set write never lands.
    const realUpdate = env2.store.update.bind(env2.store)
    env2.store.update = async (id, guard, set, ev) => {
      if ("live.collect.payStartedAt" in set) throw new Error("process died")
      return realUpdate(id, guard, set, ev)
    }
    await expect(
      env2.svc.submit(ACCOUNT, { quoteId: quote.id, idempotencyKey: KEY }),
    ).rejects.toThrow("process died")
    env2.store.update = realUpdate
    env2.advance(LIVE_STALE_MS + 1)
    const [stored] = [...env2.store.sends.values()]
    const later = await env2.make().advance(ACCOUNT, stored.id)
    expect(later.status).toBe("FAILED")
    expect(later.failureReason).toBe("COLLECT_NOT_STARTED")
    expect(env2.ibex.calls.pay).toEqual([])
  })

  it("dispatch reply lost: UNCERTAIN(dispatch), no resend, no refund, settled by a signed webhook", async () => {
    const env = setup()
    env.ibex.ctl.sendMode = "lost"
    // Direct reads name no send-info: recovery cannot identify the transfer.
    env.ibex.ctl.recipient = "none"
    const { s } = await approvedSend(env)
    expect(s.status).toBe("UNCERTAIN")
    expect(s.live!.uncertainLeg).toBe("dispatch")
    for (let i = 0; i < 3; i++) {
      env.advance(10_000)
      expect((await env.make().advance(ACCOUNT, s.id)).status).toBe("UNCERTAIN")
    }
    expect(env.ibex.calls.sendCrypto.length).toBe(1)
    expect(env.ibex.calls.mint.length).toBe(1)
    const [txId] = [...env.ibex.cryptoSends.keys()]
    const r = await env.svc.reconcileHubSignal({
      transactionId: txId,
      sendInfoId: s.live!.sendInfoId,
      webhookId: "wh-1",
    })
    expect(r).toBe("reconciled")
    const after = (await env.store.getSend(ACCOUNT, s.id))!
    expect(after.status).toBe("PENDING")
    expect(after.providerTransactionId).toBe(txId)
    expect(
      after.live!.evidence!.some((e) => e.kind === "webhook" && e.ref === "wh-1"),
    ).toBe(true)
    // Duplicate delivery is harmless.
    expect(
      await env.svc.reconcileHubSignal({
        transactionId: txId,
        sendInfoId: s.live!.sendInfoId,
        webhookId: "wh-1",
      }),
    ).toBe("reconciled")
    expect(env.ibex.calls.sendCrypto.length).toBe(1)
  })

  it("refuses a webhook whose read-back is not this clearing account, and ignores unknown send-infos", async () => {
    const env = setup()
    env.ibex.ctl.sendMode = "lost"
    const { s } = await approvedSend(env)
    env.ibex.ctl.sendAccount = "someone-else"
    const [txId] = [...env.ibex.cryptoSends.keys()]
    expect(
      await env.svc.reconcileHubSignal({
        transactionId: txId,
        sendInfoId: s.live!.sendInfoId,
      }),
    ).toBe("refused")
    expect((await env.store.getSend(ACCOUNT, s.id))!.status).toBe("UNCERTAIN")
    expect(
      await env.svc.reconcileHubSignal({ transactionId: txId, sendInfoId: "si-unknown" }),
    ).toBe("ignored")
  })

  it("crash mid-dispatch becomes UNCERTAIN(dispatch) when stale; never resent", async () => {
    const env = setup()
    const realSend = env.ibex.port.sendCrypto
    env.ibex.port.sendCrypto = async () => new Promise(() => undefined) // never answers
    const q = await env.svc.createQuote(ACCOUNT, {
      walletId: WALLET,
      address: ADDRESS,
      amount: "2",
    })
    env.pol.approvedDigests.add(q.live!.approvalDigest!)
    env.svc.submit(ACCOUNT, { quoteId: q.id, idempotencyKey: KEY })
    for (let i = 0; i < 20; i++) await Promise.resolve()
    await new Promise((r) => setImmediate(r))
    const [stored] = [...env.store.sends.values()]
    expect(stored.status).toBe("DISPATCHING")
    env.ibex.port.sendCrypto = realSend
    env.advance(LIVE_STALE_MS + 1)
    const later = await env.make().advance(ACCOUNT, stored.id)
    expect(later.status).toBe("UNCERTAIN")
    expect(later.live!.uncertainLeg).toBe("dispatch")
    expect(env.ibex.calls.sendCrypto).toEqual([])
  })

  it("never turns 'not found' or 'refunded' into a failure or a refund", async () => {
    const env = setup()
    const { s } = await approvedSend(env)
    env.ibex.cryptoSends.clear()
    env.advance(5_000)
    expect((await env.svc.advance(ACCOUNT, s.id)).status).toBe("PENDING")
    const env2 = setup()
    const { s: s2 } = await approvedSend(env2)
    env2.ibex.ctl.sendStatus = "refunded"
    env2.advance(5_000)
    expect((await env2.svc.advance(ACCOUNT, s2.id)).status).toBe("PENDING")
    for (const e of [env, env2]) expect(e.ibex.calls.mint.length).toBe(1)
  })

  const callCounts = (env: ReturnType<typeof setup>) =>
    Object.fromEntries(
      Object.entries(env.ibex.calls).map(([k, v]) => [k, (v as unknown[]).length]),
    )

  it("collected against clearing A, config replaced with B: advance and webhook hold, zero provider calls", async () => {
    const env = setup()
    const { s: s2 } = await approvedSend(env, "2", KEY2) // PENDING via A
    env.ibex.ctl.sendStatus = "failed"
    env.advance(5_000)
    expect((await env.svc.advance(ACCOUNT, s2.id)).status).toBe("PENDING") // first failed read
    env.ibex.ctl.sendMode = "lost"
    env.ibex.ctl.recipient = "none"
    const { s } = await approvedSend(env) // UNCERTAIN(dispatch), collected into A
    expect(s.live!.clearingAccountId).toBe(CLEARING)
    // A third record still collecting, and one with no stored clearing account.
    const collecting = {
      ...env.store.sends.get(s.id)!,
      id: "collecting-1",
      status: "COLLECTING" as const,
    }
    env.store.sends.set(collecting.id, structuredClone(collecting))
    const missing = structuredClone({ ...env.store.sends.get(s.id)!, id: "missing-1" })
    delete missing.live!.clearingAccountId
    env.store.sends.set(missing.id, missing)

    env.pol.clearingAccountId = "clearing-B"
    const before = callCounts(env)
    env.advance(FAILED_CONFIRM_MS + LIVE_STALE_MS)
    const svc = env.make()
    for (const id of [s.id, s2.id, collecting.id, missing.id]) {
      const held = await svc.advance(ACCOUNT, id)
      expect(held.live!.followUp).toBe("clearing_mismatch")
    }
    const [txId] = [...env.ibex.cryptoSends.keys()]
    expect(
      await svc.reconcileHubSignal({
        transactionId: txId,
        sendInfoId: s.live!.sendInfoId,
        webhookId: "wh-b",
      }),
    ).toBe("refused")
    expect(callCounts(env)).toEqual(before)
    expect(env.ibex.calls.mint.every((m) => m.accountId !== "clearing-B")).toBe(true)
    expect(env.ibex.calls.pay.every((m) => m.fromAccountId !== "clearing-B")).toBe(true)
    expect((await env.store.getSend(ACCOUNT, s.id))!.status).toBe("UNCERTAIN")
    expect((await env.store.getSend(ACCOUNT, s2.id))!.status).toBe("PENDING")
    // Stored and customer reads stay available; the webhook is still recorded.
    expect(
      (await svc.get(ACCOUNT, s.id)).live!.evidence!.some((e) => e.ref === "wh-b"),
    ).toBe(true)
    expect((await svc.getByQuote(ACCOUNT, s.quoteId)).id).toBe(s.id)
    expect((await svc.list(ACCOUNT)).length).toBeGreaterThan(0)
  })

  it("funded stage with the approval unset holds advance, webhook and refund with zero provider calls", async () => {
    const env = setup()
    const { s: s2 } = await approvedSend(env, "2", KEY2)
    env.ibex.ctl.sendStatus = "failed"
    env.advance(5_000)
    expect((await env.svc.advance(ACCOUNT, s2.id)).status).toBe("PENDING") // first failed read
    env.ibex.ctl.sendMode = "lost"
    env.ibex.ctl.recipient = "none"
    const { s } = await approvedSend(env)
    env.pol.fundedApproval = null
    const before = callCounts(env)
    env.advance(FAILED_CONFIRM_MS + LIVE_STALE_MS)
    const svc = env.make()
    expect((await svc.advance(ACCOUNT, s.id)).status).toBe("UNCERTAIN")
    expect((await svc.advance(ACCOUNT, s2.id)).status).toBe("PENDING")
    const [txId] = [...env.ibex.cryptoSends.keys()]
    expect(
      await svc.reconcileHubSignal({
        transactionId: txId,
        sendInfoId: s.live!.sendInfoId,
      }),
    ).toBe("refused")
    expect(callCounts(env)).toEqual(before)
    expect(env.events()).toContain("progress_held")
    expect((await svc.get(ACCOUNT, s.id)).live!.followUp ?? null).toBeNull()
  })
})

// ===========================================================================
/** Two verified failed reads, FAILED_CONFIRM_MS apart; the first refunds nothing. */
async function failTwice(env: ReturnType<typeof setup>, id: string) {
  env.ibex.ctl.sendStatus = "failed"
  env.advance(5_000)
  const first = await env.svc.advance(ACCOUNT, id)
  expect(first.status).toBe("PENDING")
  expect(first.live!.dispatchFailedSeenAt?.getTime()).toBe(env.now().getTime())
  expect(env.ibex.calls.mint.length).toBe(1)
  env.advance(FAILED_CONFIRM_MS)
  return env.svc.advance(ACCOUNT, id)
}

describe("live pilot: refund only after a definitive failed payout", () => {
  it("refunds T once and is REFUNDED only when the customer's credit is confirmed", async () => {
    const env = setup()
    const { s } = await approvedSend(env)
    const r = await failTwice(env, s.id)
    expect(r.status).toBe("REFUNDED")
    expect(presentSend(r)).toMatchObject({
      status: "REFUNDED",
      failureReason: "PROVIDER_FAILED",
    })
    expect(r.live!.openLock).toBeNull()
    expect(env.ibex.calls.mint).toEqual([
      { accountId: CLEARING, amountMicro: 8_360_000n },
      { accountId: WALLET, amountMicro: 8_360_000n },
    ])
    expect(env.ibex.calls.pay.map((p) => p.fromAccountId)).toEqual([WALLET, CLEARING])
    expect(env.ibex.calls.mark[1]).toMatchObject({
      senderWalletId: CLEARING,
      recipientWalletId: WALLET,
    })
    expect(env.ibex.balances.get(WALLET)).toBe(100_000_000n)
    expect(r.live!.refund).toMatchObject({
      creditTransactionId: expect.any(String),
      attempt: 1,
    })
    env.advance(5_000)
    await env.svc.advance(ACCOUNT, s.id)
    expect(env.ibex.calls.pay.length).toBe(2)
  })

  it("a lost refund reply reuses the same invoice; never a second refund", async () => {
    const env = setup()
    const { s } = await approvedSend(env)
    env.ibex.ctl.refundPayMode = "lost"
    const r = await failTwice(env, s.id)
    expect(r.status).toBe("REFUNDED")
    for (let i = 0; i < 2; i++) {
      env.advance(5_000)
      await env.make().advance(ACCOUNT, s.id)
    }
    expect(env.ibex.calls.mint.length).toBe(2)
    expect(env.ibex.calls.pay.length).toBe(2)
    expect(env.ibex.balances.get(WALLET)).toBe(100_000_000n)
  })

  it("stays REFUNDING while the credit cannot be confirmed", async () => {
    const env = setup()
    const { s } = await approvedSend(env)
    env.ibex.ctl.refundPayMode = "unavailable"
    const first = await (async () => {
      env.ibex.ctl.sendStatus = "failed"
      env.advance(5_000)
      return env.svc.advance(ACCOUNT, s.id)
    })()
    expect(first.status).toBe("PENDING")
    env.ibex.ctl.invoiceReadable = false
    env.advance(FAILED_CONFIRM_MS)
    const r = await env.svc.advance(ACCOUNT, s.id)
    expect(r.status).toBe("REFUNDING")
    // Not final: shown as PENDING with the refund named, and the lock is held.
    expect(presentSend(r)).toMatchObject({
      status: "PENDING",
      failureReason: "REFUND_PENDING",
    })
    expect(typeof r.live!.openLock).toBe("string")
    // The refund invoice could not be re-read, so it was not paid.
    expect(env.ibex.calls.pay.length).toBe(1)
    expect(r.live!.refund!.payStartedAt).toBeUndefined()
    env.ibex.ctl.invoiceReadable = true
    env.advance(5_000)
    expect((await env.make().advance(ACCOUNT, s.id)).status).toBe("REFUNDING")
    expect(env.ibex.calls.pay.length).toBe(2)
    env.advance(LIVE_STALE_MS * 3)
    expect((await env.make().advance(ACCOUNT, s.id)).status).toBe("REFUNDING")
    expect(env.ibex.calls.pay.length).toBe(2)
  })

  it("a refund invoice proven unpaid past expiry is replaced once, never paid twice", async () => {
    const env = setup()
    const { s } = await approvedSend(env)
    env.ibex.ctl.refundPayMode = "lost-unpaid"
    expect((await failTwice(env, s.id)).status).toBe("REFUNDING")
    env.ibex.ctl.refundPayMode = "ok"
    env.advance(60_000 + INVOICE_GRACE_MS + 1)
    const r = await env.make().advance(ACCOUNT, s.id)
    expect(r.status).toBe("REFUNDED")
    expect(r.live!.refund!.attempt).toBe(2)
    expect(env.ibex.balances.get(WALLET)).toBe(100_000_000n)
  })

  it("refuses a refund when a failed transfer shows chain activity, and flags it", async () => {
    const env = setup()
    const { s } = await approvedSend(env)
    env.ibex.ctl.sendStatus = "failed"
    env.ibex.ctl.failedWithHash = true
    for (let i = 0; i < 3; i++) {
      env.advance(FAILED_CONFIRM_MS)
      await env.svc.advance(ACCOUNT, s.id)
    }
    const after = (await env.store.getSend(ACCOUNT, s.id))!
    expect(after.status).toBe("UNCERTAIN")
    expect(after.live!.followUp).toBe("failed_with_chain_activity")
    expect(typeof after.live!.openLock).toBe("string")
    expect(env.events()).toContain("refund_refused_chain_activity")
    expect(env.ibex.calls.mint.length).toBe(1) // no refund invoice
  })

  it("a pending read between two failed reads restarts the confirmation", async () => {
    const env = setup()
    const { s } = await approvedSend(env)
    env.ibex.ctl.sendStatus = "failed"
    env.advance(5_000)
    await env.svc.advance(ACCOUNT, s.id)
    env.ibex.ctl.sendStatus = "pending"
    env.advance(5_000)
    const back = await env.svc.advance(ACCOUNT, s.id)
    expect(back.live!.dispatchFailedSeenAt).toBeNull()
    env.ibex.ctl.sendStatus = "failed"
    env.advance(FAILED_CONFIRM_MS)
    const again = await env.svc.advance(ACCOUNT, s.id)
    expect(again.status).toBe("PENDING") // first failed read of the new run
    expect(env.ibex.calls.mint.length).toBe(1)
  })
})

// ===========================================================================
describe("E2: IBEX fee estimate read from the exact response bytes", () => {
  it("reads the recorded TEST replies exactly and hashes the bytes IBEX sent", () => {
    for (const fee of ["0.167572", "0.16776600000000003"]) {
      const raw = feeBody(fee)
      const r = readIbexFeeEstimate(raw, IBEX_FEE_ESTIMATE_CONTRACT)
      expect(r).toMatchObject({ ok: true, text: fee, currencyId: 29 })
      expect(r.sha256).toBe(createHash("sha256").update(raw).digest("hex"))
      expect(r.body).toBe(`{"feeAmount":${fee},"currencyId":29}`)
    }
  })

  it("keeps the provider's text even where a JS number would rewrite it", () => {
    const text = "0.1677660000000000300"
    const r = readIbexFeeEstimate(
      bytes(`{ "currencyId": 29, "feeAmount": ${text} }`),
      IBEX_FEE_ESTIMATE_CONTRACT,
    )
    expect(r).toMatchObject({ ok: true, text })
    expect(String(Number(text))).not.toBe(text)
    const exp = readIbexFeeEstimate(feeBody("1.5e-7"), IBEX_FEE_ESTIMATE_CONTRACT)
    expect(exp).toMatchObject({ ok: true, text: "1.5e-7" })
    // Same body with different whitespace: same fee, different evidence hash.
    const a = readIbexFeeEstimate(feeBody("0.167572"), IBEX_FEE_ESTIMATE_CONTRACT)
    const b = readIbexFeeEstimate(
      bytes(`{"feeAmount": 0.167572, "currencyId": 29}`),
      IBEX_FEE_ESTIMATE_CONTRACT,
    )
    expect(a.ok && b.ok && a.text === b.text).toBe(true)
    expect(a.sha256).not.toBe(b.sha256)
  })

  it.each([
    ["no contract", feeBody("0.1"), null, "contract_unverified"],
    ["missing currency", bytes(`{"feeAmount":0.1}`), undefined, "ambiguous"],
    ["other currency", bytes(`{"feeAmount":0.1,"currencyId":3}`), undefined, "currency"],
    [
      "currency as text",
      bytes(`{"feeAmount":0.1,"currencyId":"29"}`),
      undefined,
      "currency",
    ],
    ["negative fee", feeBody("-0.1"), undefined, "fee"],
    ["fee missing", bytes(`{"fee":0.1,"currencyId":29}`), undefined, "ambiguous"],
    ["fee null", bytes(`{"feeAmount":null,"currencyId":29}`), undefined, "fee"],
    ["fee object", bytes(`{"feeAmount":{"v":1},"currencyId":29}`), undefined, "fee"],
    ["fee as odd text", bytes(`{"feeAmount":"0x10","currencyId":29}`), undefined, "fee"],
    [
      "repeated key",
      bytes(`{"feeAmount":0.1,"feeAmount":0.2,"currencyId":29}`),
      undefined,
      "ambiguous",
    ],
    ["array", bytes(`[{"feeAmount":0.1,"currencyId":29}]`), undefined, "shape"],
    ["not json", bytes(`fee=0.1`), undefined, "json"],
    ["huge exponent", feeBody("1e999"), undefined, "fee"],
    ["bad utf-8", new Uint8Array([0x7b, 0xff, 0x7d]), undefined, "encoding"],
  ])("refuses %s", (_n, raw, contract, reason) => {
    const r = readIbexFeeEstimate(
      raw,
      contract === undefined ? IBEX_FEE_ESTIMATE_CONTRACT : contract,
    )
    expect(r).toMatchObject({ ok: false, reason })
    expect(r.sha256).toMatch(/^[0-9a-f]{64}$/)
  })

  it("refuses an oversized body", () => {
    const pad = " ".repeat(MAX_FEE_BODY_BYTES)
    expect(
      readIbexFeeEstimate(bytes(`{"feeAmount":0.1,"currencyId":29}${pad}`), FEE_FIELD),
    ).toMatchObject({ ok: false, reason: "size" })
  })
})

describe("pricing rounds once, up, at the billable cent", () => {
  const price = (fee: string, margin = 250_000n, amount = 1_000_000n) =>
    priceLiveQuote({
      amountMicro: amount,
      estimate: parseProviderDecimal(fee)!,
      marginMicro: margin,
    })

  it("prices the recorded TEST replies", () => {
    expect(price("0.167572")).toMatchObject({
      estimateMicro: 167_572n,
      feeMicro: 420_000n,
      totalMicro: 1_420_000n,
    })
    expect(price("0.16776600000000003")).toMatchObject({
      estimateMicro: 167_767n, // ceiling to the micro, record only
      feeMicro: 420_000n,
      totalMicro: 1_420_000n,
    })
  })

  it("never rounds twice and never rounds down", () => {
    expect(price("0.17")).toMatchObject({ feeMicro: 420_000n }) // exact cent stays
    expect(price("0.170000000000000001")).toMatchObject({ feeMicro: 430_000n })
    expect(price("0.1700001")).toMatchObject({ feeMicro: 430_000n })
    expect(price("1e-30", 0n)).toMatchObject({ feeMicro: 10_000n, estimateMicro: 1n })
    expect(price("0", 0n)).toMatchObject({ feeMicro: 0n })
    expect(price("0.0000004", 0n)).toMatchObject({ estimateMicro: 1n, feeMicro: 10_000n })
  })

  it("refuses a margin that is not whole cents", () => {
    expect(price("0.1", 1n)).toBe("INVALID_FEE")
  })

  it("parses provider decimals strictly but completely", () => {
    expect(parseProviderDecimal("0.16776600000000003")).toEqual({
      coefficient: 16776600000000003n,
      exponent: -17,
    })
    expect(parseProviderDecimal("12E2")).toEqual({ coefficient: 12n, exponent: 2 })
    for (const bad of [
      "",
      "-1",
      "+1",
      "01",
      ".5",
      "1.",
      "NaN",
      "Infinity",
      "1e",
      " 1",
      "1e-999",
    ])
      expect(parseProviderDecimal(bad)).toBeUndefined()
    expect(ceilDecimal({ coefficient: 1n, exponent: -9 }, 6)).toBe(1n)
    expect(ceilDecimal({ coefficient: 3n, exponent: 0 }, 2)).toBe(300n)
  })

  it("writes the fee request amount as an IBEX decimal, not minor units", () => {
    expect(ibexDecimalUsdt(1_000_000n)).toBe("1")
    expect(ibexDecimalUsdt(7_370_000n)).toBe("7.37")
    expect(ibexDecimalUsdt(1n)).toBe("0.000001")
    expect(ibexDecimalUsdt(100_000_000n)).toBe("100")
  })
})

// ===========================================================================
describe("read-only TEST quote, end to end through the service", () => {
  it("quotes 1 USDT from the recorded reply: exact evidence kept, nothing moved", async () => {
    const env = setup(QUOTE_ONLY)
    env.ibex.ctl.estimate = feeBody("0.16776600000000003")
    const q = await env.svc.createQuote(ACCOUNT, {
      walletId: WALLET,
      address: ADDRESS,
      amount: "1",
    })
    expect(presentQuote(q)).toMatchObject({
      amount: "1.00",
      fee: "0.42",
      total: "1.42",
      simulated: false,
    })
    expect(env.ibex.calls.fee).toEqual([
      { sendInfoId: q.live!.sendInfoId, amountMicro: 1_000_000n },
    ])
    expect(q.live).toEqual({
      stage: "quote-only",
      sendInfoId: q.live!.sendInfoId,
      estimateMicro: "167767",
      estimateText: "0.16776600000000003",
      estimateCurrencyId: 29,
      estimateSha256: createHash("sha256")
        .update('{"feeAmount":0.16776600000000003,"currencyId":29}')
        .digest("hex"),
      estimateBody: '{"feeAmount":0.16776600000000003,"currencyId":29}',
      marginMicro: "250000",
    })
    const logged = env.reports.find((r) => r.event === "live_quote")!.data
    expect(logged).toMatchObject({
      stage: "quote-only",
      approvalDigest: null,
      estimateText: "0.16776600000000003",
    })
    expect(env.ibex.calls.mint).toEqual([])
    expect(env.ibex.calls.pay).toEqual([])
    expect(env.ibex.calls.sendCrypto).toEqual([])
    expect(env.store.sends.size).toBe(0)
  })

  it("a preview quote can never be submitted, even after funding opens", async () => {
    const env = setup(QUOTE_ONLY)
    const q = await env.svc.createQuote(ACCOUNT, {
      walletId: WALLET,
      address: ADDRESS,
      amount: "2",
    })
    // Everything opens later (as if the process restarted funded).
    Object.assign(env.pol, policy())
    const digest = liveApprovalDigest({
      accountId: ACCOUNT,
      walletId: WALLET,
      address: ADDRESS,
      amountMicro: q.amountMicro,
      totalMicro: q.totalMicro,
      clearingAccountId: CLEARING,
    })
    env.pol.approvedDigests.add(digest)
    expect(
      await code(env.svc.submit(ACCOUNT, { quoteId: q.id, idempotencyKey: KEY })),
    ).toBe("UNAVAILABLE")
    expect(env.events()).toContain("preview_quote_refused")
    expect(env.ibex.calls.mint).toEqual([])
    expect(env.store.sends.size).toBe(0)
  })

  it("refuses a reply in another currency without pricing it", async () => {
    const env = setup(QUOTE_ONLY)
    env.ibex.ctl.estimate = bytes(`{"feeAmount":0.16,"currencyId":3}`)
    expect(
      await code(
        env.svc.createQuote(ACCOUNT, { walletId: WALLET, address: ADDRESS, amount: "1" }),
      ),
    ).toBe("FEE_QUOTE_UNAVAILABLE")
    expect(
      env.reports.find((r) => r.event === "fee_estimate_unrecognized")?.data,
    ).toMatchObject({ reason: "currency" })
  })

  it("a fee estimate that cannot be fetched is FEE_QUOTE_UNAVAILABLE", async () => {
    const env = setup(QUOTE_ONLY)
    env.ibex.port.feeEstimate = async () => {
      throw new Error("IBEX fee estimate returned 400")
    }
    expect(
      await code(
        env.svc.createQuote(ACCOUNT, { walletId: WALLET, address: ADDRESS, amount: "1" }),
      ),
    ).toBe("FEE_QUOTE_UNAVAILABLE")
  })
})

// ===========================================================================
/** Counts every provider call made through the port. */
function countCalls(port: LiveIbexPort) {
  const counter = { n: 0 }
  for (const k of Object.keys(port) as (keyof LiveIbexPort)[]) {
    const fn = port[k] as (...a: unknown[]) => unknown
    ;(port as unknown as Record<string, unknown>)[k] = (...a: unknown[]) => {
      counter.n++
      return fn(...a)
    }
  }
  return counter
}

describe("customer reads never move money", () => {
  it.each(["completed", "failed"])(
    "get, getByQuote, list and a repeated submit read the store only (provider says %s)",
    async (status) => {
      const env = setup()
      const { q, s } = await approvedSend(env)
      env.ibex.ctl.sendStatus = status
      const calls = countCalls(env.ibex.port)
      const before = clone(env.store.sends.get(s.id))
      for (let i = 0; i < 3; i++) {
        env.advance(FAILED_CONFIRM_MS)
        const svc = env.make()
        expect((await svc.get(ACCOUNT, s.id)).status).toBe("PENDING")
        expect((await svc.getByQuote(ACCOUNT, q.id)).id).toBe(s.id)
        expect((await svc.list(ACCOUNT)).map((x) => x.status)).toEqual(["PENDING"])
        expect(
          (await svc.submit(ACCOUNT, { quoteId: q.id, idempotencyKey: KEY })).status,
        ).toBe("PENDING")
      }
      expect(calls.n).toBe(0)
      expect(env.store.sends.get(s.id)).toEqual(before)
      expect(env.ibex.calls.mint.length).toBe(1)
      expect(env.ibex.calls.pay.length).toBe(1)
      expect(env.ibex.calls.sendCrypto.length).toBe(1)
    },
  )

  it("the public surface exposes no progress or webhook path", () => {
    const env = setup()
    const pub = asUsdtSendService(env.svc)
    expect(Object.keys(pub).sort()).toEqual(
      ["capability", "createQuote", "get", "getByQuote", "list", "submit"].sort(),
    )
  })
})

describe("getByQuote on the live pilot", () => {
  it("recovers this account's send and hides every other case as NOT_FOUND", async () => {
    const env = setup({ accounts: new Set([ACCOUNT, "acct-2"]) })
    const { q, s } = await approvedSend(env)
    expect((await env.svc.getByQuote(ACCOUNT, q.id)).id).toBe(s.id)
    expect(await code(env.svc.getByQuote("acct-2", q.id))).toBe("NOT_FOUND")
    expect(await code(env.svc.getByQuote(ACCOUNT, "no-such-quote"))).toBe("NOT_FOUND")
    const env2 = setup(QUOTE_ONLY)
    const preview = await env2.svc.createQuote(ACCOUNT, {
      walletId: WALLET,
      address: ADDRESS,
      amount: "1",
    })
    expect(await code(env2.svc.getByQuote(ACCOUNT, preview.id))).toBe("NOT_FOUND")
  })
})

// ===========================================================================
describe("open-transfer lock: one unresolved matching transfer at a time", () => {
  it("blocks a fresh quote with a different fee, from another device, until a confirmed outcome", async () => {
    const env = setup()
    env.ibex.ctl.sendMode = "lost"
    const { s } = await approvedSend(env, "2")
    expect(s.status).toBe("UNCERTAIN")
    // Another device, a new quote whose fee lands in another cent.
    env.ibex.ctl.estimate = feeBody("0.91")
    const other = env.make()
    const q2 = await other.createQuote(ACCOUNT, {
      walletId: WALLET,
      address: ADDRESS,
      amount: "2",
    })
    expect(q2.feeMicro).not.toBe(s.feeMicro)
    env.pol.approvedDigests.add(q2.live!.approvalDigest!)
    expect(
      await code(other.submit(ACCOUNT, { quoteId: q2.id, idempotencyKey: KEY2 })),
    ).toBe("TRANSFER_IN_PROGRESS")
    expect(env.ibex.calls.mint.length).toBe(1)
    // A different transfer (another amount) is not blocked.
    const q3 = await other.createQuote(ACCOUNT, {
      walletId: WALLET,
      address: ADDRESS,
      amount: "3",
    })
    env.pol.approvedDigests.add(q3.live!.approvalDigest!)
    const s3 = await other.submit(ACCOUNT, {
      quoteId: q3.id,
      idempotencyKey: "33333333-3333-4333-8333-333333333333",
    })
    expect(s3.id).not.toBe(s.id)
  })

  it("the unique lock decides a race the pre-check cannot see", async () => {
    const env = setup()
    const quotes: Quote[] = []
    for (const fee of ["0.11", "0.22"]) {
      env.ibex.ctl.estimate = feeBody(fee)
      const q = await env.svc.createQuote(ACCOUNT, {
        walletId: WALLET,
        address: ADDRESS,
        amount: "2",
      })
      env.pol.approvedDigests.add(q.live!.approvalDigest!)
      quotes.push(q)
    }
    const realFind = env.store.findOpenTransfer
    env.store.findOpenTransfer = async () => null // both pass the pre-check
    const results = await Promise.all(
      quotes.map((q, i) =>
        code(
          env.svc.submit(ACCOUNT, {
            quoteId: q.id,
            idempotencyKey: i ? KEY2 : KEY,
          }),
        ),
      ),
    )
    env.store.findOpenTransfer = realFind
    expect(results.sort()).toEqual(["TRANSFER_IN_PROGRESS", "no-error"])
    expect(env.store.sends.size).toBe(1)
    expect(env.ibex.calls.pay.length).toBe(1)
  })

  it("a confirmed failure with nothing moved releases the lock", async () => {
    const env = setup()
    env.ibex.ctl.markFails = true
    const { s } = await approvedSend(env, "2")
    expect(s.status).toBe("FAILED")
    expect(s.live!.openLock).toBeNull()
    env.ibex.ctl.markFails = false
    env.ibex.ctl.estimate = feeBody("0.5")
    const { s: s2 } = await approvedSend(env, "2", KEY2)
    expect(s2.status).toBe("PENDING")
  })
})

// ===========================================================================
describe("finality needs recipient proof", () => {
  it("a completed read without send-info and chain hash is not final; the lock stays", async () => {
    const env = setup()
    const { s } = await approvedSend(env)
    env.ibex.ctl.sendStatus = "completed"
    env.ibex.ctl.recipient = "none"
    env.advance(5_000)
    const r = await env.svc.advance(ACCOUNT, s.id)
    expect(r.status).toBe("PENDING")
    expect(r.live!.followUp).toBe("completion_unproven:send_info")
    expect(typeof r.live!.openLock).toBe("string")
    expect(r.txHash).toBeUndefined()
  })

  it("a signed webhook's recipient facts complete the proof", async () => {
    const env = setup()
    const { s } = await approvedSend(env)
    env.ibex.ctl.sendStatus = "completed"
    env.ibex.ctl.recipient = "none"
    env.advance(5_000)
    const hash = chainHash(77)
    const r = await env.svc.reconcileHubSignal({
      transactionId: s.providerTransactionId!,
      sendInfoId: s.live!.sendInfoId,
      webhookId: "wh-9",
      facts: {
        sendInfoId: s.live!.sendInfoId,
        address: ADDRESS,
        networkTransactionId: hash,
      },
    })
    expect(r).toBe("reconciled")
    const done = (await env.store.getSend(ACCOUNT, s.id))!
    expect(done.status).toBe("COMPLETED")
    expect(done.txHash).toBe(hash)
    expect(done.live?.collect?.debitTransactionId).toEqual(expect.any(String))
    expect(presentSend(done)).toMatchObject({
      status: "COMPLETED",
      txHash: hash,
      fundingDebitId: done.live?.collect?.debitTransactionId,
    })
    expect(presentSend({ ...done, live: undefined }).fundingDebitId).toBeNull()
    expect(presentSend({ ...done, simulated: true }).fundingDebitId).toBeNull()
  })

  it("a different destination address is never completed", async () => {
    const env = setup()
    const { s } = await approvedSend(env)
    env.ibex.ctl.sendStatus = "completed"
    env.ibex.ctl.recipient = "wrong-address"
    env.advance(5_000)
    const r = await env.svc.advance(ACCOUNT, s.id)
    expect(r.status).toBe("PENDING")
    expect(r.live!.followUp).toBe("completion_unproven:address")
  })

  it("conflicting recipient facts from the webhook are refused and flagged", async () => {
    const env = setup()
    const { s } = await approvedSend(env)
    const r = await env.svc.reconcileHubSignal({
      transactionId: s.providerTransactionId!,
      sendInfoId: s.live!.sendInfoId,
      facts: { address: OTHER_ADDRESS },
    })
    expect(r).toBe("reconciled") // recorded; the read-back then refuses to finalize
    env.ibex.ctl.sendStatus = "completed"
    env.advance(5_000)
    const after = await env.svc.advance(ACCOUNT, s.id)
    expect(after.status).toBe("PENDING")
    expect(after.live!.followUp).toMatch(/^recipient_conflict|^completion_unproven/)
  })
})

// ===========================================================================
// Synthetic mainnet node: one receipt, its block, a finalized head.
const TX = chainHash(500)
const BLOCK = chainHash(501)
const topic = (a: string) => "0x" + "0".repeat(24) + a.slice(2).toLowerCase()
const units = (n: bigint) => "0x" + n.toString(16).padStart(64, "0")
const SENDER = "0x" + "2".repeat(40)

function transferLog(
  o: { to?: string; amount?: bigint; index?: string; token?: string } = {},
) {
  return {
    address: o.token ?? USDT_CONTRACT,
    topics: [TRANSFER_TOPIC, topic(SENDER), topic(o.to ?? ADDRESS)],
    data: units(o.amount ?? 7_370_000n),
    logIndex: o.index ?? "0x3",
    removed: false,
    transactionHash: TX,
    blockHash: BLOCK,
    blockNumber: "0x100",
  }
}

function fakeNode(
  o: {
    chainId?: string
    genesis?: string | null
    receipt?: Record<string, unknown> | null
    logs?: Record<string, unknown>[]
    finalized?: string
    canonical?: string
    down?: boolean
  } = {},
) {
  const calls: string[] = []
  const rpc = async (method: string, params: unknown[]) => {
    calls.push(method)
    if (o.down) throw new Error("Ethereum RPC unavailable")
    if (method === "eth_chainId") return o.chainId ?? "0x1"
    if (method === "eth_getTransactionReceipt")
      return o.receipt === null
        ? null
        : {
            transactionHash: TX,
            status: "0x1",
            blockNumber: "0x100",
            blockHash: BLOCK,
            logs: o.logs ?? [transferLog()],
            ...o.receipt,
          }
    if (method !== "eth_getBlockByNumber") throw new Error("unexpected " + method)
    const tag = params[0]
    if (tag === "0x0")
      return o.genesis === null
        ? null
        : { number: "0x0", hash: o.genesis ?? MAINNET_GENESIS_HASH }
    if (tag === MAINNET_CHECKPOINT.number) return { ...MAINNET_CHECKPOINT }
    if (tag === "finalized") return { number: o.finalized ?? "0x140", hash: chainHash(9) }
    if (tag === "0x100") return { number: "0x100", hash: o.canonical ?? BLOCK }
    return null
  }
  return { verify: ethereumRecipientVerifier(rpc), calls }
}

const expectTerms = { txHash: TX, address: ADDRESS, amountMicro: 7_370_000n }

describe("on-chain recipient proof (synthetic receipts)", () => {
  it("an exact, finalized, canonical credit to the approved address proves", async () => {
    const node = fakeNode()
    expect(await node.verify(expectTerms)).toEqual({
      ok: true,
      blockNumber: "0x100",
      blockHash: BLOCK,
      finalized: "0x140",
    })
    expect(node.calls.every((m) => m.startsWith("eth_get") || m === "eth_chainId")).toBe(
      true,
    )
  })

  it("falls back to the recorded checkpoint where genesis is pruned", async () => {
    expect((await fakeNode({ genesis: null }).verify(expectTerms)).ok).toBe(true)
  })

  const refused: [string, Parameters<typeof fakeNode>[0], string][] = [
    ["another chain", { chainId: "0x5" }, "network"],
    ["another genesis", { genesis: chainHash(1) }, "network"],
    ["another token", { logs: [transferLog({ token: OTHER_ADDRESS })] }, "no_transfer"],
    ["another address", { logs: [transferLog({ to: OTHER_ADDRESS })] }, "no_transfer"],
    [
      "a fee taken out of the amount",
      { logs: [transferLog({ amount: 7_370_000n - 910_000n })] },
      "amount_mismatch",
    ],
    [
      "a fee taken in a second transfer back",
      {
        logs: [
          transferLog(),
          {
            ...transferLog({ index: "0x4", amount: 1n }),
            topics: [TRANSFER_TOPIC, topic(ADDRESS), topic(SENDER)],
          },
        ],
      },
      "amount_mismatch",
    ],
    ["a removed log", { logs: [{ ...transferLog(), removed: true }] }, "log_displaced"],
    [
      "a log from another block",
      { logs: [{ ...transferLog(), blockHash: chainHash(2) }] },
      "log_displaced",
    ],
    ["a duplicate log", { logs: [transferLog(), transferLog()] }, "log_duplicate"],
    ["a failed receipt", { receipt: { status: "0x0" } }, "receipt_failed"],
    ["a missing receipt", { receipt: null }, "receipt_missing"],
    [
      "another transaction's receipt",
      { receipt: { transactionHash: chainHash(3) } },
      "receipt_hash",
    ],
    ["a block above finalized", { finalized: "0xff" }, "not_final"],
    ["a replaced block", { canonical: chainHash(4) }, "noncanonical"],
    ["an unreachable node", { down: true }, "rpc_unavailable"],
  ]
  it.each(refused)("refuses %s", async (_name, node, reason) => {
    expect(await fakeNode(node).verify(expectTerms)).toEqual({ ok: false, reason })
  })

  it("refuses a different amount, address or hash than approved", async () => {
    const v = fakeNode().verify
    expect((await v({ ...expectTerms, amountMicro: 7_369_999n })).ok).toBe(false)
    expect((await v({ ...expectTerms, address: OTHER_ADDRESS })).ok).toBe(false)
    expect((await v({ ...expectTerms, txHash: "0x1234" })).ok).toBe(false)
  })
})

describe("COMPLETED needs the on-chain recipient proof", () => {
  it("completes on a matching chain proof and records it", async () => {
    const env = setup()
    const { s } = await approvedSend(env)
    env.ibex.ctl.sendStatus = "completed"
    env.advance(5_000)
    const done = await env.svc.advance(ACCOUNT, s.id)
    expect(done.status).toBe("COMPLETED")
    expect(env.chainCalls).toEqual([
      { txHash: done.txHash, address: ADDRESS, amountMicro: 7_370_000n },
    ])
    expect(done.live!.evidence!.some((e) => e.kind === "chain_verified")).toBe(true)
  })

  it("does not need IBEX to echo the address when send-info and chain match", async () => {
    const env = setup()
    const { s } = await approvedSend(env)
    env.ibex.ctl.sendStatus = "completed"
    env.ibex.ctl.recipient = "no-address"
    env.advance(5_000)
    expect((await env.svc.advance(ACCOUNT, s.id)).status).toBe("COMPLETED")
  })

  it("stays PENDING with its lock when the chain does not show this transaction; nothing else moves", async () => {
    // The node's only receipt is for another hash than IBEX names.
    const env = setup({}, { chain: fakeNode().verify })
    const { s } = await approvedSend(env)
    env.ibex.ctl.sendStatus = "completed"
    const before = {
      sends: env.ibex.calls.sendCrypto.length,
      mints: env.ibex.calls.mint.length,
    }
    env.advance(5_000)
    const r = await env.svc.advance(ACCOUNT, s.id)
    expect(r.status).toBe("PENDING")
    expect(r.live!.followUp).toBe("completion_unproven:chain_receipt_hash")
    expect(typeof r.live!.openLock).toBe("string")
    expect(r.txHash).toBeUndefined()
    expect(env.ibex.calls.sendCrypto.length).toBe(before.sends)
    expect(env.ibex.calls.mint.length).toBe(before.mints)
  })

  it("stays PENDING when no chain check is configured", async () => {
    const env = setup({}, { chain: null })
    const { s } = await approvedSend(env)
    env.ibex.ctl.sendStatus = "completed"
    env.advance(5_000)
    const r = await env.svc.advance(ACCOUNT, s.id)
    expect(r.status).toBe("PENDING")
    expect(r.live!.followUp).toBe("completion_unproven:chain_unconfigured")
  })

  it("a webhook completion goes through the same check", async () => {
    const env = setup({}, { chain: async () => ({ ok: false, reason: "not_final" }) })
    const { s } = await approvedSend(env)
    env.ibex.ctl.sendStatus = "completed"
    env.advance(5_000)
    const r = await env.svc.reconcileHubSignal({
      transactionId: s.providerTransactionId!,
      sendInfoId: s.live!.sendInfoId,
      webhookId: "wh-chain",
    })
    expect(r).toBe("reconciled")
    const after = (await env.store.getSend(ACCOUNT, s.id))!
    expect(after.status).toBe("PENDING")
    expect(after.live!.followUp).toBe("completion_unproven:chain_not_final")
  })

  it("a failed read and a quote-only pilot never ask the chain", async () => {
    const env = setup()
    const { s } = await approvedSend(env)
    env.ibex.ctl.sendStatus = "failed"
    env.advance(5_000)
    await env.svc.advance(ACCOUNT, s.id)
    const quoteOnly = setup(QUOTE_ONLY)
    await quoteOnly.svc.createQuote(ACCOUNT, {
      walletId: WALLET,
      address: ADDRESS,
      amount: "7.37",
    })
    expect(env.chainCalls).toEqual([])
    expect(quoteOnly.chainCalls).toEqual([])
  })
})

// ===========================================================================
describe("public status: every internal state serializes", () => {
  const ALL_INTERNAL = [
    "SUBMITTING",
    "PENDING",
    "UNCERTAIN",
    "COMPLETED",
    "FAILED",
    "COLLECTING",
    "COLLECTED",
    "DISPATCHING",
    "REFUNDING",
    "REFUNDED",
  ] as const

  it.each(ALL_INTERNAL)("%s maps into the public enum", (status) => {
    const shown = publicStatus({ status, failureReason: "PROVIDER_FAILED" })
    expect(PUBLIC_USDT_SEND_STATUSES).toContain(shown.status)
  })

  it("REFUNDING is not final; REFUNDED is its own terminal value", () => {
    expect(publicStatus({ status: "REFUNDING" })).toEqual({
      status: "PENDING",
      failureReason: "REFUND_PENDING",
    })
    expect(
      publicStatus({ status: "REFUNDED", failureReason: "PROVIDER_FAILED" }),
    ).toEqual({ status: "REFUNDED", failureReason: "PROVIDER_FAILED" })
    expect(publicStatus({ status: "COLLECTED" }).status).toBe("SUBMITTING")
    expect(publicStatus({ status: "BOGUS" as unknown as "FAILED" }).status).toBe(
      "UNCERTAIN",
    )
  })
})

// ===========================================================================
// Durable recovery: the advance worker, the pre-pay invoice re-read and the
// lost-dispatch recovery.

let leaseSeq = 0
function liveWorker(
  env: ReturnType<typeof setup>,
  service: { advance: (a: string, id: string) => Promise<Send> } = env.make(),
) {
  return usdtSendLiveWorker({
    service,
    store: env.store,
    policy: env.pol,
    now: env.now,
    newId: () => `lease-${++leaseSeq}`,
    report: (event, data) => env.reports.push({ event, data }),
  })
}

/** Counts every IBEX port call from now on. */
function countProviderCalls(env: ReturnType<typeof setup>) {
  let count = 0
  const port = env.ibex.port as unknown as Record<string, (...a: unknown[]) => unknown>
  for (const k of Object.keys(port)) {
    const real = port[k]
    port[k] = (...a: unknown[]) => {
      count++
      return real(...a)
    }
  }
  return () => count
}

/** A send held at COLLECTED: the clearing float is too low to dispatch. */
async function heldSend(env: ReturnType<typeof setup>, amount = "3", key = KEY) {
  const float = env.pol.clearingFloatMinMicro
  env.pol.clearingFloatMinMicro = 1_000_000_000n
  const { s } = await approvedSend(env, amount, key)
  env.pol.clearingFloatMinMicro = float
  expect(s.status).toBe("COLLECTED")
  return s
}

const stored = async (env: ReturnType<typeof setup>, id: string) =>
  (await env.store.getSend(ACCOUNT, id))!

describe("advance worker: start, stop, cadence, fairness, leases", () => {
  it.each([
    ["quote-only", QUOTE_ONLY],
    ["closed code gates", { evidence: LIVE_EVIDENCE }],
    ["no executive approval", { fundedApproval: null }],
  ])("%s: claims nothing and makes no provider call", async (_n, over) => {
    const env = setup()
    const s = await heldSend(env)
    Object.assign(env.pol, over)
    const calls = countProviderCalls(env)
    const claim = jest.spyOn(env.store, "claimDue")
    env.advance(WORKER_CADENCE_MS * 10)
    expect(await liveWorker(env).runDue()).toEqual({ claimed: 0, advanced: 0, errors: 0 })
    expect(claim).not.toHaveBeenCalled()
    expect(calls()).toBe(0)
    expect((await stored(env, s.id)).status).toBe("COLLECTED")
  })

  it("advances a held send once; cadence keeps it from being re-read at once", async () => {
    const env = setup()
    const s = await heldSend(env)
    const w = liveWorker(env)
    expect(await w.runDue()).toEqual({ claimed: 1, advanced: 1, errors: 0 })
    const after = await stored(env, s.id)
    expect(after.status).toBe("PENDING")
    expect(after.live!.lease).toBeNull()
    expect(env.ibex.calls.sendCrypto.length).toBe(1)
    expect((await w.runDue()).claimed).toBe(0)
    env.advance(WORKER_CADENCE_MS)
    expect((await w.runDue()).claimed).toBe(1)
    expect(env.ibex.calls.sendCrypto.length).toBe(1)
    expect(env.ibex.calls.pay.length).toBe(1)
  })

  it("serves the least recently checked send first", async () => {
    const env = setup()
    env.pol.clearingFloatMinMicro = 1_000_000_000n // every dispatch stays held
    const ids: string[] = []
    for (const [amount, key] of [
      ["2", "aaaaaaaaaaaaaaaa1"],
      ["3", "aaaaaaaaaaaaaaaa2"],
      ["4", "aaaaaaaaaaaaaaaa3"],
    ]) {
      ids.push((await approvedSend(env, amount, key)).s.id)
      env.advance(1)
    }
    const svc = env.make()
    const seen: string[] = []
    const w = liveWorker(env, {
      advance: (a, id) => {
        seen.push(id)
        return svc.advance(a, id)
      },
    })
    for (let i = 0; i < 4; i++) {
      await w.runDue({ limit: 1 })
      env.advance(WORKER_CADENCE_MS)
    }
    expect(seen).toEqual([ids[0], ids[1], ids[2], ids[0]])
    expect(env.ibex.calls.sendCrypto).toEqual([])
  })

  it("two workers racing lease disjoint sends; each money move happens once", async () => {
    const env = setup()
    const a = await heldSend(env, "2", "bbbbbbbbbbbbbbbb1")
    const b = await heldSend(env, "3", "bbbbbbbbbbbbbbbb2")
    const totals = await Promise.all([liveWorker(env).runDue(), liveWorker(env).runDue()])
    expect(totals.reduce((n, t) => n + t.advanced, 0)).toBe(2)
    expect(env.ibex.calls.sendCrypto.map((c) => c.amountMicro).sort()).toEqual([
      2_000_000n,
      3_000_000n,
    ])
    for (const s of [a, b]) expect((await stored(env, s.id)).status).toBe("PENDING")
    expect(env.ibex.calls.pay.length).toBe(2)
  })

  it("a crashed worker's lease lapses; the restart dispatches once", async () => {
    const env = setup()
    const s = await heldSend(env)
    // A worker leased the send and died without releasing it.
    const dead = await env.store.claimDue({
      now: env.now(),
      lease: "dead",
      leaseMs: WORKER_LEASE_MS,
      dueBefore: env.now(),
      limit: 10,
    })
    expect(dead.map((d) => d.id)).toEqual([s.id])
    const w = liveWorker(env)
    expect((await w.runDue()).claimed).toBe(0)
    env.advance(WORKER_LEASE_MS + 1)
    expect((await w.runDue()).advanced).toBe(1)
    expect((await stored(env, s.id)).status).toBe("PENDING")
    expect(env.ibex.calls.sendCrypto.length).toBe(1)
  })

  it("a worker that dies mid-dispatch: the restart marks UNCERTAIN and never resends", async () => {
    const env = setup()
    env.ibex.ctl.recipient = "none"
    const s = await heldSend(env)
    const hung: unknown[] = []
    const realSend = env.ibex.port.sendCrypto
    env.ibex.port.sendCrypto = async (a) => {
      hung.push(a)
      return new Promise(() => undefined) // the process dies here
    }
    liveWorker(env).runDue()
    for (let i = 0; i < 50; i++) await Promise.resolve()
    await new Promise((r) => setImmediate(r))
    expect((await stored(env, s.id)).status).toBe("DISPATCHING")
    env.ibex.port.sendCrypto = realSend
    env.advance(WORKER_LEASE_MS + 1)
    const w = liveWorker(env)
    await w.runDue()
    const u = await stored(env, s.id)
    expect(u.status).toBe("UNCERTAIN")
    expect(u.live!.uncertainLeg).toBe("dispatch")
    for (let i = 0; i < 3; i++) {
      env.advance(RECOVERY_POLL_MS)
      await w.runDue()
    }
    expect(hung.length).toBe(1)
    expect(env.ibex.calls.sendCrypto).toEqual([])
    expect(env.ibex.calls.pay.length).toBe(1)
    expect(env.ibex.calls.mint.length).toBe(1)
    expect((await stored(env, s.id)).status).toBe("UNCERTAIN")
  })

  it("killed: reads continue; no dispatch, no new refund until cleared", async () => {
    const env = setup()
    const held = await heldSend(env, "2", "cccccccccccccccc1")
    const { s } = await approvedSend(env, "3", "cccccccccccccccc2")
    expect(s.status).toBe("PENDING")
    env.pol.killed = true
    const w = liveWorker(env)
    await w.runDue()
    expect((await stored(env, held.id)).status).toBe("COLLECTED")
    expect(env.events()).toContain("dispatch_held")
    // The pending one fails twice: it reaches REFUNDING, but nothing is minted
    // or paid while killed.
    env.ibex.ctl.sendStatus = "failed"
    env.advance(WORKER_CADENCE_MS)
    await w.runDue()
    env.advance(FAILED_CONFIRM_MS)
    await w.runDue()
    expect((await stored(env, s.id)).status).toBe("REFUNDING")
    expect(env.events()).toContain("refund_held")
    expect(env.ibex.calls.mint.length).toBe(2) // the two collections only
    expect(env.ibex.calls.pay.length).toBe(2)
    expect(env.ibex.calls.sendCrypto.length).toBe(1)
    env.pol.killed = false
    env.advance(WORKER_CADENCE_MS)
    await w.runDue()
    expect((await stored(env, s.id)).status).toBe("REFUNDED")
    expect(env.ibex.calls.mint.length).toBe(3)
  })

  it("a stop between sends frees the unworked leases", async () => {
    const env = setup()
    await heldSend(env, "2", "dddddddddddddddd1")
    await heldSend(env, "3", "dddddddddddddddd2")
    expect(await liveWorker(env).runDue({ stopped: () => true })).toEqual({
      claimed: 2,
      advanced: 0,
      errors: 0,
    })
    expect((await liveWorker(env).runDue()).advanced).toBe(2)
  })

  it("one failing send does not stop the pass and its lease is freed", async () => {
    const env = setup()
    const a = await heldSend(env, "2", "eeeeeeeeeeeeeeee1")
    await heldSend(env, "3", "eeeeeeeeeeeeeeee2")
    const svc = env.make()
    const w = liveWorker(env, {
      advance: async (acct, id) => {
        if (id === a.id) throw new Error("store down")
        return svc.advance(acct, id)
      },
    })
    expect(await w.runDue()).toEqual({ claimed: 2, advanced: 1, errors: 1 })
    expect((await stored(env, a.id)).live!.lease).toBeNull()
    expect(env.events()).toContain("worker_advance_failed")
  })
})

// ===========================================================================
describe("the exact fixed invoice is re-read before the customer is debited", () => {
  it("reads the issuer's invoice transaction and the invoice, then pays once", async () => {
    const env = setup()
    const order: string[] = []
    const port = env.ibex.port as unknown as Record<
      string,
      (...a: unknown[]) => Promise<unknown>
    >
    for (const k of ["transactionDetails", "invoiceFromHash", "payInvoice"]) {
      const real = port[k]
      port[k] = (...a: unknown[]) => {
        order.push(k)
        return real(...a)
      }
    }
    const { s } = await approvedSend(env)
    expect(s.status).toBe("PENDING")
    expect(order.slice(0, 3)).toEqual([
      "transactionDetails",
      "invoiceFromHash",
      "payInvoice",
    ])
    const verified = s.live!.evidence!.find((e) => e.kind === "invoice_verified")
    expect(verified).toMatchObject({ ref: s.live!.collect!.invoiceTransactionId })
    expect(verified!.sha256).toMatch(/^[0-9a-f]{64}$/)
  })

  it.each(["amount", "issuer", "currency", "hash", "missing"] as const)(
    "an invoice whose %s does not match is never paid",
    async (tamper) => {
      const env = setup()
      env.ibex.ctl.invoiceTamper = tamper
      const { s } = await approvedSend(env)
      expect(s.status).toBe("FAILED")
      expect(s.failureReason).toBe("COLLECT_NOT_STARTED")
      expect(s.live!.openLock).toBeNull()
      expect(env.ibex.calls.pay).toEqual([])
      expect(env.ibex.calls.sendCrypto).toEqual([])
      expect(env.ibex.balances.get(WALLET)).toBe(100_000_000n)
    },
  )

  it.each([
    ["no invoice transaction id from the mint", { mintTxId: false }, "no_transaction_id"],
    ["an invoice about to expire", { invoiceTtlMs: 20_000 }, "expiring"],
    ["an unreadable invoice", { invoiceReadable: false }, "unavailable"],
  ])("%s: not paid", async (_n, ctl, reason) => {
    const env = setup()
    Object.assign(env.ibex.ctl, ctl)
    const { s } = await approvedSend(env)
    expect(s.status).toBe("FAILED")
    expect(env.ibex.calls.pay).toEqual([])
    expect(env.reports.find((r) => r.event === "collect_not_started")!.data.reason).toBe(
      `invoice_${reason}`,
    )
  })

  it("a refund invoice that does not match is not paid and is flagged", async () => {
    const env = setup()
    const { s } = await approvedSend(env)
    env.ibex.ctl.invoiceTamper = "amount"
    const r = await failTwice(env, s.id)
    expect(r.status).toBe("REFUNDING")
    expect(r.live!.followUp).toBe("refund_invoice_unverified:amount")
    expect(env.ibex.calls.pay.length).toBe(1)
  })

  it("is a precondition, not a debit cap: E6 stays closed in code", () => {
    expect(LIVE_EVIDENCE.E6).toBe(false)
    expect(missingEvidence(LIVE_EVIDENCE)).toContain("E6")
  })

  it("reader: refuses a settled, foreign or different invoice", () => {
    const hash = "a".repeat(64)
    const tx = {
      id: "tx-1",
      accountId: CLEARING,
      transactionTypeId: 1,
      currencyId: 29,
      amount: 1.42,
      invoice: { hash, bolt11: "lnbc1", stateId: 0 },
    }
    const inv = {
      hash,
      bolt11: "lnbc1",
      stateId: 0,
      expiryDateUtc: "2026-12-02T12:10:00Z",
    }
    const want = {
      transactionId: "tx-1",
      accountId: CLEARING,
      hash,
      bolt11: "lnbc1",
      amountMicro: 1_420_000n,
      now: new Date("2026-12-02T12:00:00Z"),
      minRemainingMs: 30_000,
    }
    expect(readInvoiceBeforePay(tx, inv, want).ok).toBe(true)
    const refused = (t: unknown, i: unknown) => {
      const r = readInvoiceBeforePay(t, i, want)
      return r.ok ? "ok" : r.reason
    }
    expect(refused(tx, { ...inv, stateId: 1 })).toBe("state")
    expect(refused(tx, { ...inv, bolt11: "lnbc2" })).toBe("bolt11")
    expect(refused({ ...tx, amount: 1.420001 }, inv)).toBe("amount")
    expect(refused({ ...tx, transactionTypeId: 2 }, inv)).toBe("type")
    expect(refused({ ...tx, id: "tx-2" }, inv)).toBe("id")
  })
})

// ===========================================================================
describe("lost dispatch reply: recovery only from this send's own send-info", () => {
  async function lostDispatch(env: ReturnType<typeof setup>, amount = "7.37") {
    env.ibex.ctl.sendMode = "lost"
    const { s } = await approvedSend(env, amount)
    expect(s.status).toBe("UNCERTAIN")
    expect(s.live!.uncertainLeg).toBe("dispatch")
    expect(s.providerTransactionId).toBeUndefined()
    env.advance(5_000)
    return s
  }
  const extraSend = (
    env: ReturnType<typeof setup>,
    id: string,
    sendInfoId: string,
    createdAt = env.now(),
  ) =>
    env.ibex.cryptoSends.set(id, { id, sendInfoId, amountMicro: 7_370_000n, createdAt })

  it("adopts the one transaction whose direct read names this send-info, then completes", async () => {
    const env = setup()
    const s = await lostDispatch(env)
    const [txId] = [...env.ibex.cryptoSends.keys()]
    const r = await env.svc.advance(ACCOUNT, s.id)
    expect(r.status).toBe("PENDING")
    expect(r.providerTransactionId).toBe(txId)
    expect(r.live!.evidence!.map((e) => e.kind)).toContain("dispatch_recovered")
    expect(env.ibex.calls.list[0]).toEqual({ accountId: CLEARING, page: 0, limit: 50 })
    env.ibex.ctl.sendStatus = "completed"
    env.advance(5_000)
    const done = await env.svc.advance(ACCOUNT, s.id)
    expect(done.status).toBe("COMPLETED")
    expect(done.txHash).toMatch(/^0x[0-9a-f]{64}$/)
    // A late signed webhook for the same transfer converges on the same receipt.
    expect(
      await env.svc.reconcileHubSignal({
        transactionId: txId,
        sendInfoId: s.live!.sendInfoId,
        webhookId: "wh-late",
      }),
    ).toBe("reconciled")
    const final = await stored(env, s.id)
    expect(final.status).toBe("COMPLETED")
    expect(final.providerTransactionId).toBe(txId)
    expect(env.ibex.calls.sendCrypto.length).toBe(1)
    expect(env.ibex.calls.mint.length).toBe(1)
  })

  it("keeps Checking with evidence when IBEX does not name the send-info; never resends or refunds", async () => {
    const env = setup()
    env.ibex.ctl.recipient = "none"
    const s = await lostDispatch(env)
    const r = await env.svc.advance(ACCOUNT, s.id)
    expect(r.status).toBe("UNCERTAIN")
    expect(presentSend(r).status).toBe("UNCERTAIN")
    expect(r.providerTransactionId).toBeUndefined()
    expect(r.live!.followUp).toBe("dispatch_unresolved:no_send_info")
    expect(r.live!.recovery).toMatchObject({
      reason: "no_send_info",
      rows: 1,
      candidates: 1,
      attempts: 1,
    })
    // Bounded: no second list poll inside the interval.
    env.advance(RECOVERY_POLL_MS - 10_000)
    await env.svc.advance(ACCOUNT, s.id)
    expect(env.ibex.calls.list.length).toBe(1)
    // Even a provider "failed" status on an unidentified row refunds nothing.
    env.ibex.ctl.sendStatus = "failed"
    for (let i = 0; i < 3; i++) {
      env.advance(RECOVERY_POLL_MS)
      await env.svc.advance(ACCOUNT, s.id)
    }
    const later = await stored(env, s.id)
    expect(later.status).toBe("UNCERTAIN")
    expect(later.live!.recovery!.attempts).toBe(4)
    expect(
      later.live!.evidence!.filter((e) => e.kind === "dispatch_recovery_unproven").length,
    ).toBe(1)
    expect(typeof later.live!.openLock).toBe("string")
    expect(env.ibex.calls.sendCrypto.length).toBe(1)
    expect(env.ibex.calls.mint.length).toBe(1)
  })

  it("a coincidental amount and date for another send-info is not this transfer", async () => {
    const env = setup()
    const s = await lostDispatch(env)
    env.ibex.cryptoSends.clear() // this dispatch never executed
    extraSend(env, "cs-900", "si-someone-else")
    const r = await env.svc.advance(ACCOUNT, s.id)
    expect(r.status).toBe("UNCERTAIN")
    expect(r.providerTransactionId).toBeUndefined()
    expect(r.live!.recovery!.reason).toBe("no_match")
    expect(env.ibex.calls.detail).toEqual(["cs-900"])
    expect(env.ibex.calls.mint.length).toBe(1)
  })

  it("does not read rows from before the dispatch started", async () => {
    const env = setup()
    const s = await lostDispatch(env)
    env.ibex.cryptoSends.clear()
    extraSend(
      env,
      "cs-old",
      s.live!.sendInfoId,
      new Date(env.now().getTime() - 60 * 60_000),
    )
    const r = await env.svc.advance(ACCOUNT, s.id)
    expect(r.live!.recovery!.reason).toBe("no_candidates")
    expect(env.ibex.calls.detail).toEqual([])
  })

  it("two transactions naming this send-info: contradictory, nothing adopted", async () => {
    const env = setup()
    const s = await lostDispatch(env)
    extraSend(env, "cs-901", s.live!.sendInfoId)
    const r = await env.svc.advance(ACCOUNT, s.id)
    expect(r.status).toBe("UNCERTAIN")
    expect(r.providerTransactionId).toBeUndefined()
    expect(r.live!.followUp).toBe("dispatch_recovery_conflict:multiple_matches")
  })

  it("a read naming this send-info but another address: conflict, nothing adopted", async () => {
    const env = setup()
    env.ibex.ctl.recipient = "wrong-address"
    const s = await lostDispatch(env)
    const r = await env.svc.advance(ACCOUNT, s.id)
    expect(r.providerTransactionId).toBeUndefined()
    expect(r.live!.followUp).toBe("dispatch_recovery_conflict:address")
  })

  it("bounds direct reads; unread candidates are never assumed", async () => {
    const env = setup()
    const s = await lostDispatch(env)
    for (let i = 0; i < 6; i++) extraSend(env, `cs-95${i}`, `si-other-${i}`)
    const r = await env.svc.advance(ACCOUNT, s.id)
    expect(env.ibex.calls.detail.length).toBe(RECOVERY_MAX_DETAILS)
    expect(r.live!.recovery).toMatchObject({
      reason: "too_many_candidates",
      candidates: 7,
    })
    expect(r.providerTransactionId).toBeUndefined()
  })

  it("waits when a matching payout and an unreadable payout are both candidates", async () => {
    const env = setup()
    const s = await lostDispatch(env)
    const [txId] = [...env.ibex.cryptoSends.keys()]
    extraSend(env, "cs-900", "another-payment")
    const details = env.ibex.port.getCryptoSendTransaction
    env.ibex.port.getCryptoSendTransaction = async (id) => {
      if (id === "cs-900") throw new Error("read timed out")
      return details(id)
    }

    const held = await env.svc.advance(ACCOUNT, s.id)
    expect(held.status).toBe("UNCERTAIN")
    expect(held.providerTransactionId).toBeUndefined()
    expect(held.live!.recovery!.reason).toBe("detail_unavailable")

    env.ibex.port.getCryptoSendTransaction = details
    env.advance(RECOVERY_POLL_MS)
    expect((await env.make().advance(ACCOUNT, s.id)).providerTransactionId).toBe(txId)
    expect(env.ibex.calls.sendCrypto).toHaveLength(1)
    expect(env.ibex.calls.pay).toHaveLength(1)
  })

  it.each([false, true])(
    "checks past a full last page before adoption (more rows: %s)",
    async (hasMore) => {
      const env = setup()
      const s = await lostDispatch(env)
      const [txId] = [...env.ibex.cryptoSends.keys()]
      const [match] = (await env.ibex.port.listAccountTransactions({
        accountId: CLEARING,
        page: 0,
        limit: 1,
      })) as Array<Record<string, unknown>>
      env.ibex.port.listAccountTransactions = async ({ page, limit }) => {
        const other = { ...match, amount: 2 }
        if (page === RECOVERY_PAGES) return hasMore ? [other] : []
        expect(limit).toBe(RECOVERY_PAGE_SIZE)
        return Array.from({ length: limit }, (_, i) =>
          page === 0 && i === 0 ? match : other,
        )
      }

      const after = await env.svc.advance(ACCOUNT, s.id)
      expect(after.providerTransactionId).toBe(hasMore ? undefined : txId)
      expect(after.live?.recovery?.reason === "page_limit").toBe(hasMore)
      expect(env.ibex.calls.sendCrypto).toHaveLength(1)
      expect(env.ibex.calls.pay).toHaveLength(1)
    },
  )

  it("an unavailable list keeps Checking", async () => {
    const env = setup()
    const s = await lostDispatch(env)
    env.ibex.ctl.listUnavailable = true
    const r = await env.svc.advance(ACCOUNT, s.id)
    expect(r.status).toBe("UNCERTAIN")
    expect(r.live!.recovery!.reason).toBe("list_unavailable")
  })

  it("a webhook first: the worker reads back that transaction and lists nothing", async () => {
    const env = setup()
    const s = await lostDispatch(env)
    const [txId] = [...env.ibex.cryptoSends.keys()]
    await env.svc.reconcileHubSignal({
      transactionId: txId,
      sendInfoId: s.live!.sendInfoId,
    })
    env.advance(5_000)
    const r = await env.svc.advance(ACCOUNT, s.id)
    expect(r.providerTransactionId).toBe(txId)
    expect(env.ibex.calls.list).toEqual([])
  })

  it("polling and a webhook racing converge on one transaction", async () => {
    const env = setup()
    const s = await lostDispatch(env)
    const [txId] = [...env.ibex.cryptoSends.keys()]
    await Promise.all([
      env.svc.advance(ACCOUNT, s.id),
      env
        .make()
        .reconcileHubSignal({ transactionId: txId, sendInfoId: s.live!.sendInfoId }),
    ])
    const r = await stored(env, s.id)
    expect(r.providerTransactionId).toBe(txId)
    expect(r.live!.followUp ?? null).toBeNull()
  })

  it("a webhook naming a different transaction than the adopted one is flagged", async () => {
    const env = setup()
    const s = await lostDispatch(env)
    await env.svc.advance(ACCOUNT, s.id)
    extraSend(env, "cs-777", s.live!.sendInfoId)
    expect(
      await env.svc.reconcileHubSignal({
        transactionId: "cs-777",
        sendInfoId: s.live!.sendInfoId,
      }),
    ).toBe("refused")
    const r = await stored(env, s.id)
    expect(r.providerTransactionId).not.toBe("cs-777")
    expect(r.live!.followUp).toBe("transaction_conflict")
  })

  it("readers: list rows are hints; identity needs the send-info", () => {
    const at = new Date("2026-12-02T12:00:00Z")
    const row = {
      id: "cs-1",
      createdAt: "2026-12-02T12:00:01Z",
      accountId: CLEARING,
      amount: 7.37,
      currencyId: 29,
      transactionTypeId: 10,
    }
    const pick = (rows: unknown) =>
      selectDispatchCandidates(rows, {
        accountId: CLEARING,
        amountMicro: 7_370_000n,
        startedAt: at,
      })
    expect(pick({})).toEqual({ ok: false, reason: "list_shape" })
    expect(pick([row])).toEqual({ ok: true, ids: ["cs-1"], rows: 1 })
    for (const bad of [
      { amount: 7.370001 },
      { amount: 7.38 },
      { currencyId: 3 },
      { transactionTypeId: 2 },
      { accountId: "x" },
      { createdAt: "2026-12-02T11:00:00Z" },
    ])
      expect(pick([{ ...row, ...bad }])).toEqual({ ok: true, ids: [], rows: 1 })
    const want = { sendInfoId: "si-1", address: ADDRESS }
    expect(identifyDispatch({}, want)).toEqual({
      kind: "unidentified",
      reason: "no_send_info",
    })
    expect(identifyDispatch({ cryptoSendInfosId: "si-2" }, want)).toEqual({
      kind: "other",
    })
    expect(
      identifyDispatch({ sendInfo: { id: "si-1" }, cryptoSendInfosId: "si-2" }, want),
    ).toEqual({ kind: "conflict", reason: "send_info_conflict" })
    expect(identifyDispatch({ sendInfo: { id: "si-1" } }, want)).toMatchObject({
      kind: "match",
    })
  })
})

// ===========================================================================
// Single-transfer TEST permit (USDT_SEND_SINGLE_TEST_PERMIT).

const PERMIT_NOW = new Date("2026-12-02T12:00:00Z") // setup()'s clock
const PERMIT_TERMS = {
  accountId: ACCOUNT,
  walletId: WALLET,
  address: ADDRESS,
  amountMicro: "1000000",
  totalMicro: "1170000", // 1.00 + ceil_cent(0.167572 + 0 margin)
  clearingAccountId: CLEARING,
}
const PERMIT_DIGEST = liveApprovalDigest(PERMIT_TERMS)

function permitOf(over: Partial<SingleTestPermit> = {}): SingleTestPermit {
  return {
    id: "permit-1",
    ref: "owner-go-unit",
    accountId: ACCOUNT,
    walletId: WALLET,
    address: ADDRESS,
    amountMicro: 1_000_000n,
    totalMicro: 1_170_000n,
    clearingAccountId: CLEARING,
    approvalDigest: PERMIT_DIGEST,
    expiresAt: new Date(PERMIT_NOW.getTime() + 60 * 60_000),
    ...over,
  }
}

/** What resolveLivePilot gives for a valid permit: broad gates closed. */
function permitSetup(over: Partial<LivePilotPolicy> = {}) {
  const env = setup({
    evidence: LIVE_EVIDENCE,
    fundedApproval: null,
    marginMicro: 0n,
    maxTotalMicro: 1_170_000n,
    dailyMaxMicro: 1_170_000n,
    approvedDigests: new Set([PERMIT_DIGEST]),
    permit: permitOf(),
    ...over,
  })
  env.ibex.ctl.estimate = feeBody("0.167572")
  return env
}
const quoteOne = (env: ReturnType<typeof setup>, amount = "1.00") =>
  env.svc.createQuote(ACCOUNT, { walletId: WALLET, address: ADDRESS, amount })

describe("single-transfer permit: configuration", () => {
  const SANDBOX = Object.freeze({ ibexEnvironment: "sandbox" })
  const permitJson = {
    kind: "flash-usdt-send-single-test-permit:v1",
    environment: "test",
    ibexEnvironment: "sandbox",
    accountId: ACCOUNT,
    walletId: WALLET,
    address: ADDRESS,
    amount: "1.00",
    total: "1.17",
    clearingAccountId: CLEARING,
    approvalDigest: PERMIT_DIGEST,
    expiresAt: "2026-12-02T18:00:00Z",
    ref: "owner-go-2026-12-02",
  }
  const env = (permit: unknown, over: Record<string, string | undefined> = {}) => ({
    USDT_SEND_MODE: "test-pilot",
    USDT_SEND_LIVE_ENVIRONMENT: "test",
    USDT_SEND_LIVE_STAGE: "funded",
    USDT_SEND_LIVE_ACCOUNTS: ACCOUNT,
    USDT_SEND_LIVE_WALLETS: WALLET,
    USDT_SEND_LIVE_DESTINATIONS: ADDRESS,
    USDT_SEND_LIVE_MARGIN: "0",
    USDT_SEND_LIVE_MAX_TOTAL: "25",
    USDT_SEND_LIVE_DAILY_MAX: "60",
    USDT_SEND_CLEARING_ACCOUNT_ID: CLEARING,
    USDT_SEND_LIVE_CLEARING_FLOAT_MIN: "5",
    USDT_SEND_SINGLE_TEST_PERMIT:
      typeof permit === "string" ? permit : JSON.stringify(permit),
    ...over,
  })

  it("opens that one transfer only, with caps at its total and no evidence proven", () => {
    const p = resolveLivePilot(env(permitJson), SANDBOX, PERMIT_NOW)
    expect(p).not.toBeNull()
    expect(p!.permit).toMatchObject({
      accountId: ACCOUNT,
      walletId: WALLET,
      address: ADDRESS,
      amountMicro: 1_000_000n,
      totalMicro: 1_170_000n,
      clearingAccountId: CLEARING,
      approvalDigest: PERMIT_DIGEST,
      expiresAt: new Date("2026-12-02T18:00:00Z"),
    })
    expect(Object.isFrozen(p!.permit)).toBe(true)
    expect([p!.maxTotalMicro, p!.dailyMaxMicro]).toEqual([1_170_000n, 1_170_000n])
    expect([...p!.approvedDigests]).toEqual([PERMIT_DIGEST])
    // Hard evidence is untouched; the broad funded gate stays closed.
    expect(p!.evidence).toBe(LIVE_EVIDENCE)
    expect(LIVE_EVIDENCE.E3).toBe(false)
    expect(FUNDED_STAGE_APPROVAL).toBeNull()
    expect(liveFundedOpen(p!)).toBe(false)
    expect(livePilotMovesMoney(p!)).toBe(true)
    expect(SINGLE_TEST_PERMIT_ASSUMPTIONS.internalFeeZero).toBe(
      "owner-accepted-unverified",
    )
  })

  it("still resolves once expired, so the approved send can reconcile", () => {
    const later = new Date("2026-12-03T00:00:00Z")
    expect(resolveLivePilot(env(permitJson), SANDBOX, later)?.permit).toBeDefined()
  })

  it("without a permit, funded stays locked as before", () => {
    const p = resolveLivePilot(env(""), SANDBOX, PERMIT_NOW)
    expect(p!.permit).toBeUndefined()
    expect(livePilotMovesMoney(p!)).toBe(false)
  })

  it.each([
    ["not JSON", "{"],
    ["two scopes", JSON.stringify([permitJson, permitJson])],
    ["extra key", { ...permitJson, second: "x" }],
    ["missing key", { ...permitJson, ref: undefined }],
    ["non-string", { ...permitJson, total: 1.17 }],
    ["wrong kind", { ...permitJson, kind: "flash-usdt-send-test-approval:v1" }],
    ["production environment", { ...permitJson, environment: "production" }],
    ["other IBEX environment", { ...permitJson, ibexEnvironment: "production" }],
    ["amount not 1.00", { ...permitJson, amount: "1.01" }],
    ["total above 1.25", { ...permitJson, total: "1.26" }],
    ["total not whole cents", { ...permitJson, total: "1.175" }],
    ["total not above amount", { ...permitJson, total: "1.00" }],
    ["non-UTC expiry", { ...permitJson, expiresAt: "2026-12-02T18:00:00+00:00" }],
    ["long expiry", { ...permitJson, expiresAt: "2026-12-03T12:00:01Z" }],
    ["digest of other terms", { ...permitJson, total: "1.18" }],
    ["clearing is the wallet", { ...permitJson, clearingAccountId: WALLET }],
    ["bad address", { ...permitJson, address: "0x123" }],
  ])("refuses a malformed permit (%s): the pilot stays off", (_n, permit) => {
    expect(resolveLivePilot(env(permit), SANDBOX, PERMIT_NOW)).toBeNull()
  })

  it.each([
    ["quote-only stage", { USDT_SEND_LIVE_STAGE: "quote-only" }],
    ["a second account", { USDT_SEND_LIVE_ACCOUNTS: `${ACCOUNT},acct-2` }],
    ["a second wallet", { USDT_SEND_LIVE_WALLETS: `${WALLET},usdt-wallet-2` }],
    ["a second address", { USDT_SEND_LIVE_DESTINATIONS: `${ADDRESS},${OTHER_ADDRESS}` }],
    ["another clearing account", { USDT_SEND_CLEARING_ACCOUNT_ID: "clearing-2" }],
    ["another approved digest", { USDT_SEND_LIVE_APPROVED_DIGESTS: "a".repeat(64) }],
    ["a per-send cap below the total", { USDT_SEND_LIVE_MAX_TOTAL: "1.10" }],
  ])("refuses a pilot scope wider than the permit (%s)", (_n, over) => {
    expect(resolveLivePilot(env(permitJson, over), SANDBOX, PERMIT_NOW)).toBeNull()
  })

  it("never resolves on a production IBEX environment", () => {
    expect(
      resolveLivePilot(env(permitJson), { ibexEnvironment: "production" }, PERMIT_NOW),
    ).toBeNull()
  })
})

describe("single-transfer permit: the one transfer", () => {
  it("quotes, collects exactly T and dispatches exactly A under normal authorization", async () => {
    const env = permitSetup()
    expect((await env.svc.capability(ACCOUNT)).unavailableReason).toBeNull()
    const q = await quoteOne(env)
    expect([q.amountMicro, q.feeMicro, q.totalMicro]).toEqual([
      "1000000",
      "170000",
      "1170000",
    ])
    expect(q.live).toMatchObject({
      stage: "funded",
      approvalDigest: PERMIT_DIGEST,
      permitId: "permit-1",
      clearingAccountId: CLEARING,
    })
    const s = await env.svc.submit(ACCOUNT, { quoteId: q.id, idempotencyKey: KEY })
    expect(s.status).toBe("PENDING")
    expect(env.limit).toHaveBeenCalledWith(ACCOUNT, "submit")
    expect(env.authorize).toHaveBeenCalledWith(ACCOUNT, WALLET, 1_170_000n)
    expect(env.ibex.calls.mint).toEqual([
      { accountId: CLEARING, amountMicro: 1_170_000n },
    ])
    expect(env.ibex.calls.pay).toEqual([
      { fromAccountId: WALLET, bolt11: s.live!.collect!.bolt11 },
    ])
    expect(env.ibex.calls.sendCrypto).toEqual([
      {
        fromAccountId: CLEARING,
        sendInfoId: q.live!.sendInfoId,
        amountMicro: 1_000_000n,
      },
    ])
    const approved = s.live!.evidence!.find((e) => e.kind === "approved")!
    expect(approved).toMatchObject({ sha256: PERMIT_DIGEST, ref: "permit-1" })
    expect(approved.detail).toContain("owner-accepted-unverified")
    // Completion still needs the read-back and the on-chain proof.
    env.ibex.ctl.sendStatus = "completed"
    env.advance(5_000)
    expect((await env.svc.advance(ACCOUNT, s.id)).status).toBe("COMPLETED")
    expect(env.chainCalls).toEqual([
      expect.objectContaining({ address: ADDRESS, amountMicro: 1_000_000n }),
    ])
  })

  it("a send-guard refusal stops it before collection", async () => {
    const env = permitSetup()
    env.authorize.mockRejectedValueOnce(new UsdtSendError("ABOVE_MAXIMUM"))
    const q = await quoteOne(env)
    expect(
      await code(env.svc.submit(ACCOUNT, { quoteId: q.id, idempotencyKey: KEY })),
    ).toBe("ABOVE_MAXIMUM")
    expect(env.ibex.calls.mint).toEqual([])
  })

  it("is spent once: no second transfer while open, after completion, or after restart", async () => {
    // A wide daily cap, so the durable approval-digest index alone must refuse.
    const env = permitSetup({ dailyMaxMicro: 60_000_000n })
    const q = await quoteOne(env)
    const s = await env.svc.submit(ACCOUNT, { quoteId: q.id, idempotencyKey: KEY })
    const q2 = await quoteOne(env)
    expect(
      await code(env.svc.submit(ACCOUNT, { quoteId: q2.id, idempotencyKey: KEY2 })),
    ).toBe("TRANSFER_IN_PROGRESS")
    env.ibex.ctl.sendStatus = "completed"
    env.advance(5_000)
    expect((await env.svc.advance(ACCOUNT, s.id)).status).toBe("COMPLETED")
    // A fresh process (same durable store) and a fresh quote: the unique
    // approval digest refuses the second send.
    const restarted = env.make()
    const q3 = await restarted.createQuote(ACCOUNT, {
      walletId: WALLET,
      address: ADDRESS,
      amount: "1.00",
    })
    expect(
      await code(
        restarted.submit(ACCOUNT, {
          quoteId: q3.id,
          idempotencyKey: "77777777-8888-4999-aaaa-bbbbbbbbbbbb",
        }),
      ),
    ).toBe("UNAVAILABLE")
    expect(env.events()).toContain("approval_already_used")
    expect(env.ibex.calls.pay.length).toBe(1)
    expect(env.ibex.calls.sendCrypto.length).toBe(1)
  })

  it("refuses any other amount, and a total that differs from the permit", async () => {
    const env = permitSetup()
    expect(await code(quoteOne(env, "1.01"))).toBe("UNAVAILABLE")
    expect(env.ibex.calls.sendInfo).toEqual([]) // refused before IBEX
    env.ibex.ctl.estimate = feeBody("0.15") // T would be 1.15, not 1.17
    expect(await code(quoteOne(env))).toBe("UNAVAILABLE")
    env.ibex.ctl.estimate = feeBody("0.18") // T would be 1.18: beyond the cap
    expect(await code(quoteOne(env))).toBe("ABOVE_MAXIMUM")
    expect(env.events()).toContain("permit_terms_refused")
    expect(env.store.sends.size).toBe(0)
  })

  it("never accepts a preview quote or a quote priced under another permit", async () => {
    const env = permitSetup()
    // A quote-only preview priced while no permit was set.
    const permit = env.pol.permit
    delete env.pol.permit
    const preview = await env.make().createQuote(ACCOUNT, {
      walletId: WALLET,
      address: ADDRESS,
      amount: "1.00",
    })
    env.pol.permit = permit
    expect(preview.live!.stage).toBe("quote-only")
    expect(
      await code(env.svc.submit(ACCOUNT, { quoteId: preview.id, idempotencyKey: KEY })),
    ).toBe("UNAVAILABLE")
    expect(env.events()).toContain("preview_quote_refused")
    // Priced under permit-1, submitted where only permit-2 is set.
    const q = await quoteOne(env)
    env.pol.permit = permitOf({ id: "permit-2" })
    expect(
      await code(env.make().submit(ACCOUNT, { quoteId: q.id, idempotencyKey: KEY2 })),
    ).toBe("UNAVAILABLE")
    expect(env.events()).toContain("permit_terms_refused")
    expect(env.ibex.calls.mint).toEqual([])
  })

  it("on expiry stops new quotes and collection", async () => {
    const env = permitSetup({
      permit: permitOf({ expiresAt: new Date(PERMIT_NOW.getTime() + 60_000) }),
    })
    const q = await quoteOne(env)
    env.advance(61_000) // the quote itself is still valid
    expect(
      await code(env.svc.submit(ACCOUNT, { quoteId: q.id, idempotencyKey: KEY })),
    ).toBe("UNAVAILABLE")
    expect(await code(quoteOne(env))).toBe("UNAVAILABLE")
    expect(env.events()).toContain("permit_expired")
    expect((await env.svc.capability(ACCOUNT)).unavailableReason).not.toBeNull()
    expect(env.ibex.calls.mint).toEqual([])
    expect(env.ibex.calls.pay).toEqual([])
  })

  it("after expiry, the approved send still reconciles to completion", async () => {
    const env = permitSetup({
      permit: permitOf({ expiresAt: new Date(PERMIT_NOW.getTime() + 60_000) }),
    })
    const q = await quoteOne(env)
    const s = await env.svc.submit(ACCOUNT, { quoteId: q.id, idempotencyKey: KEY })
    expect(s.status).toBe("PENDING")
    env.advance(10 * 60_000)
    env.ibex.ctl.sendStatus = "completed"
    expect((await env.svc.advance(ACCOUNT, s.id)).status).toBe("COMPLETED")
  })

  it("after expiry, a lost dispatch reply is still recovered from its own send-info", async () => {
    const env = permitSetup({
      permit: permitOf({ expiresAt: new Date(PERMIT_NOW.getTime() + 60_000) }),
    })
    env.ibex.ctl.sendMode = "lost"
    const q = await quoteOne(env)
    const s = await env.svc.submit(ACCOUNT, { quoteId: q.id, idempotencyKey: KEY })
    expect(s.status).toBe("UNCERTAIN")
    env.advance(10 * 60_000)
    const r = await env.svc.advance(ACCOUNT, s.id)
    expect(r.providerTransactionId).toBeDefined()
    expect(r.status).toBe("PENDING")
    expect(env.ibex.calls.sendCrypto.length).toBe(1) // recovered, never resent
  })

  it("holds every other row: nothing under the permit but its own send moves", async () => {
    const env = permitSetup()
    const q = await quoteOne(env)
    const s = await env.svc.submit(ACCOUNT, { quoteId: q.id, idempotencyKey: KEY })
    const other = structuredClone(env.store.sends.get(s.id)!)
    other.id = "foreign-1"
    other.quoteId = "foreign-quote"
    other.idempotencyKey = KEY2
    other.status = "COLLECTED"
    other.providerTransactionId = undefined
    other.live!.permitId = undefined
    other.live!.approvalDigest = "b".repeat(64)
    other.live!.openLock = "c".repeat(64)
    other.live!.sendInfoId = "si-foreign"
    env.store.sends.set(other.id, other)
    env.advance(5_000)
    const held = await env.svc.advance(ACCOUNT, other.id)
    expect(held.status).toBe("COLLECTED")
    expect(env.events()).toContain("permit_scope_hold")
    expect(env.ibex.calls.sendCrypto.length).toBe(1) // only the permitted send
    // A row claiming the permit id with a different approval is held too.
    env.store.sends.get(other.id)!.live!.permitId = "permit-1"
    env.advance(5_000)
    expect((await env.svc.advance(ACCOUNT, other.id)).status).toBe("COLLECTED")
    expect(env.ibex.calls.sendCrypto.length).toBe(1)
  })

  it("the kill switch still stops it", async () => {
    const env = permitSetup({ killed: true })
    expect(await code(quoteOne(env))).toBe("UNAVAILABLE")
    expect(env.ibex.calls.sendInfo).toEqual([])
  })
})

// ===========================================================================
// Production (USDT_SEND_MODE=production; production-config.ts). Synthetic ids
// and addresses only.

const PROD_RUNTIME = Object.freeze({ ibexEnvironment: "production" })
const PROD_TERMS = {
  accountId: ACCOUNT,
  walletId: WALLET,
  address: ADDRESS,
  amountMicro: "1000000",
  maxTotalMicro: "1250000",
  boundTotalMicro: "1180000",
  clearingAccountId: CLEARING,
}
const PROD_DIGEST = productionPilotDigest(PROD_TERMS)
const BOUND_DIGEST = productionPilotDigest({ ...PROD_TERMS, boundTotalMicro: "1180000" })
const ACCEPTED = PRODUCTION_INVOICE_EXACTNESS_ACCEPTANCE!
const ADDRESS_2 = "0x" + "2".repeat(40)
const ADDRESS_3 = "0x" + "3".repeat(40)

function prodPilotOf(over: Partial<ProductionPilot> = {}): ProductionPilot {
  return {
    id: "prod-pilot-1",
    ref: "owner-go-prod-unit",
    accountId: ACCOUNT,
    walletId: WALLET,
    address: ADDRESS,
    amountMicro: 1_000_000n,
    maxTotalMicro: 1_250_000n,
    boundTotalMicro: 1_180_000n,
    clearingAccountId: CLEARING,
    approvalDigest: PROD_DIGEST,
    expiresAt: new Date(PERMIT_NOW.getTime() + 60 * 60_000),
    ...over,
  }
}

/** What resolveProductionUsdtSend gives for each stage. */
function prodPolicy(
  stage: "private-quote" | "pilot" | "general",
  over: Partial<LivePilotPolicy> = {},
  pilot: ProductionPilot = prodPilotOf(),
): Partial<LivePilotPolicy> {
  const common = {
    evidence: LIVE_EVIDENCE,
    fundedApproval: null,
    marginMicro: 10_000n,
    minMicro: 1_000_000n,
    approvedDigests: new Set<string>(),
    permit: undefined,
  }
  if (stage === "private-quote")
    return {
      ...common,
      stage: "quote-only",
      clearingAccountId: undefined,
      clearingFloatMinMicro: undefined,
      maxTotalMicro: 5_000_000n,
      dailyMaxMicro: 5_000_000n,
      accounts: new Set([ACCOUNT]),
      wallets: new Set<string>(),
      destinations: new Set([ADDRESS]),
      production: { stage, acceptance: ACCEPTED, accountDailyCapMicro: 5_000_000n },
      ...over,
    }
  if (stage === "general")
    return {
      ...common,
      stage: "funded",
      clearingAccountId: CLEARING,
      clearingFloatMinMicro: 5_000_000n,
      maxTotalMicro: 5_000_000n,
      dailyMaxMicro: 5_000_000n,
      accounts: new Set<string>(),
      wallets: new Set<string>(),
      destinations: new Set<string>(),
      production: { stage, acceptance: ACCEPTED, accountDailyCapMicro: 5_000_000n },
      ...over,
    }
  return {
    ...common,
    stage: "funded",
    clearingAccountId: CLEARING,
    clearingFloatMinMicro: 5_000_000n,
    maxTotalMicro: pilot.maxTotalMicro,
    dailyMaxMicro: pilot.maxTotalMicro,
    accounts: new Set([pilot.accountId]),
    wallets: new Set([pilot.walletId]),
    destinations: new Set([pilot.address]),
    production: {
      stage,
      acceptance: ACCEPTED,
      pilot,
      accountDailyCapMicro: pilot.maxTotalMicro,
    },
    ...over,
  }
}

function prodSetup(
  stage: "private-quote" | "pilot" | "general",
  over: Partial<LivePilotPolicy> = {},
  opts: {
    pilot?: ProductionPilot
    eligible?: (accountId: string, walletId: string) => Promise<boolean>
    deps?: Partial<Parameters<typeof usdtLiveSendService>[0]>
  } = {},
) {
  const eligible = jest.fn(opts.eligible ?? (async () => true))
  const env = setup(prodPolicy(stage, over, opts.pilot), {
    deps: {
      eligibleWallet: eligible,
      productionAdmission: async () => true,
      ...opts.deps,
    },
  })
  // 0.167572 + 0.01 margin = 0.177572, rounded up once: F 0.18, T 1.18.
  env.ibex.ctl.estimate = feeBody("0.167572")
  return { ...env, eligible }
}

const prodPilotJson = {
  kind: "flash-usdt-send-production-pilot:v1",
  environment: "production",
  ibexEnvironment: "production",
  accountId: ACCOUNT,
  walletId: WALLET,
  address: ADDRESS,
  amount: "1.00",
  maxTotal: "1.25",
  total: "1.18",
  clearingAccountId: CLEARING,
  approvalDigest: PROD_DIGEST,
  expiresAt: "2026-12-02T18:00:00Z",
  ref: "owner-go-prod-unit",
}
const prodEnv = (
  stage: string,
  over: Record<string, string | undefined> = {},
): Record<string, string | undefined> => ({
  USDT_SEND_MODE: "production",
  USDT_SEND_PRODUCTION_ENVIRONMENT: "production",
  USDT_SEND_PRODUCTION_STAGE: stage,
  ...(stage === "private-quote"
    ? {
        USDT_SEND_PRODUCTION_QUOTE_ACCOUNTS: ACCOUNT,
        USDT_SEND_PRODUCTION_QUOTE_DESTINATIONS: ADDRESS,
      }
    : {
        USDT_SEND_PRODUCTION_CLEARING_ACCOUNT_ID: CLEARING,
        USDT_SEND_PRODUCTION_CLEARING_RESERVE_MIN: "5",
      }),
  ...(stage === "pilot"
    ? { USDT_SEND_PRODUCTION_PILOT: JSON.stringify(prodPilotJson) }
    : {}),
  ...over,
})
const resolveProd = (env: Record<string, string | undefined>, runtime = PROD_RUNTIME) =>
  resolveProductionUsdtSend(env, runtime, PERMIT_NOW)

describe("production: configuration is explicit and independent of TEST", () => {
  it("resolves the pilot on production IBEX only, with no TEST gate opened", () => {
    const p = resolveProd(prodEnv("pilot"))!
    expect(p).not.toBeNull()
    expect(p.production).toMatchObject({ stage: "pilot", acceptance: ACCEPTED })
    expect(p.production!.pilot).toMatchObject({
      accountId: ACCOUNT,
      walletId: WALLET,
      address: ADDRESS,
      amountMicro: 1_000_000n,
      maxTotalMicro: 1_250_000n,
      clearingAccountId: CLEARING,
      approvalDigest: PROD_DIGEST,
    })
    expect(p.production!.pilot!.boundTotalMicro).toBe(1_180_000n)
    expect([p.marginMicro, p.minMicro, p.maxTotalMicro, p.dailyMaxMicro]).toEqual([
      10_000n,
      1_000_000n,
      1_250_000n,
      1_250_000n,
    ])
    expect([...p.accounts, ...p.wallets, ...p.destinations]).toEqual([
      ACCOUNT,
      WALLET,
      ADDRESS,
    ])
    expect(p.permit).toBeUndefined()
    expect(liveFundedOpen(p)).toBe(false)
    expect(productionMovesMoney(p)).toBe(true)
    expect(livePilotMovesMoney(p)).toBe(true)
    // TEST evidence and approval stay exactly as they were.
    expect(p.evidence).toBe(LIVE_EVIDENCE)
    expect(LIVE_EVIDENCE.E3).toBe(false)
    expect(FUNDED_STAGE_APPROVAL).toBeNull()
    expect(ACCEPTED.scope).toBe("same-org-internal-zero-fee-usdt-invoice")
  })

  it("resolves general with the fixed per-account gross cap and margin", () => {
    const p = resolveProd(prodEnv("general"))!
    expect(p.production).toMatchObject({
      stage: "general",
      accountDailyCapMicro: 5_000_000n,
    })
    expect([p.marginMicro, p.maxTotalMicro, p.clearingFloatMinMicro]).toEqual([
      10_000n,
      5_000_000n,
      5_000_000n,
    ])
    expect(p.accounts.size + p.wallets.size + p.destinations.size).toBe(0)
    expect(productionMovesMoney(p)).toBe(true)
  })

  it("private quotes resolve read-only: nothing can move money", () => {
    const p = resolveProd(prodEnv("private-quote"))!
    expect(p.stage).toBe("quote-only")
    expect(p.clearingAccountId).toBeUndefined()
    expect(productionMovesMoney(p)).toBe(false)
    expect(livePilotMovesMoney(p)).toBe(false)
  })

  it("binds an exact total only with its own digest", () => {
    const bound = { ...prodPilotJson, total: "1.18", approvalDigest: BOUND_DIGEST }
    const p = resolveProd(
      prodEnv("pilot", { USDT_SEND_PRODUCTION_PILOT: JSON.stringify(bound) }),
    )
    expect(p!.production!.pilot!.boundTotalMicro).toBe(1_180_000n)
    const wrong = { ...prodPilotJson, total: "1.19" } // digest of a different total
    expect(
      resolveProd(
        prodEnv("pilot", { USDT_SEND_PRODUCTION_PILOT: JSON.stringify(wrong) }),
      ),
    ).toBeNull()
  })

  it("either kill switch kills; without the executive acceptance nothing moves", () => {
    expect(
      resolveProd(prodEnv("pilot", { USDT_SEND_PRODUCTION_KILL: "1" }))!.killed,
    ).toBe(true)
    expect(resolveProd(prodEnv("general", { USDT_SEND_LIVE_KILL: "true" }))!.killed).toBe(
      true,
    )
    const locked = resolveProductionUsdtSend(
      prodEnv("pilot"),
      PROD_RUNTIME,
      PERMIT_NOW,
      null,
    )
    expect(locked).not.toBeNull()
    expect(productionMovesMoney(locked!)).toBe(false)
  })

  it.each([
    ["a sandbox runtime", prodEnv("pilot"), { ibexEnvironment: "sandbox" }],
    ["an unknown runtime", prodEnv("pilot"), { ibexEnvironment: undefined }],
    [
      "the TEST mode name",
      prodEnv("pilot", { USDT_SEND_MODE: "test-pilot" }),
      PROD_RUNTIME,
    ],
    [
      "no explicit environment",
      prodEnv("pilot", { USDT_SEND_PRODUCTION_ENVIRONMENT: undefined }),
      PROD_RUNTIME,
    ],
    ["an unknown stage", prodEnv("funded"), PROD_RUNTIME],
    [
      "a TEST environment knob",
      prodEnv("pilot", { USDT_SEND_LIVE_ENVIRONMENT: "test" }),
      PROD_RUNTIME,
    ],
    [
      "a TEST stage knob",
      prodEnv("general", { USDT_SEND_LIVE_STAGE: "funded" }),
      PROD_RUNTIME,
    ],
    [
      "a TEST permit",
      prodEnv("pilot", { USDT_SEND_SINGLE_TEST_PERMIT: "{}" }),
      PROD_RUNTIME,
    ],
    [
      "TEST approvals",
      prodEnv("general", { USDT_SEND_LIVE_APPROVED_DIGESTS: "a".repeat(64) }),
      PROD_RUNTIME,
    ],
    [
      "simulation accounts",
      prodEnv("private-quote", { USDT_SEND_SIMULATION_ACCOUNTS: ACCOUNT }),
      PROD_RUNTIME,
    ],
    [
      "a pilot in general",
      prodEnv("general", { USDT_SEND_PRODUCTION_PILOT: JSON.stringify(prodPilotJson) }),
      PROD_RUNTIME,
    ],
    [
      "a pilot in private-quote",
      prodEnv("private-quote", {
        USDT_SEND_PRODUCTION_PILOT: JSON.stringify(prodPilotJson),
      }),
      PROD_RUNTIME,
    ],
    [
      "allowlists in the pilot",
      prodEnv("pilot", { USDT_SEND_PRODUCTION_QUOTE_ACCOUNTS: ACCOUNT }),
      PROD_RUNTIME,
    ],
    [
      "allowlists in general",
      prodEnv("general", { USDT_SEND_PRODUCTION_QUOTE_DESTINATIONS: ADDRESS }),
      PROD_RUNTIME,
    ],
    [
      "no pilot",
      prodEnv("pilot", { USDT_SEND_PRODUCTION_PILOT: undefined }),
      PROD_RUNTIME,
    ],
    [
      "a reserve below 1.00",
      prodEnv("general", { USDT_SEND_PRODUCTION_CLEARING_RESERVE_MIN: "0.99" }),
      PROD_RUNTIME,
    ],
    [
      "a reserve not in cents",
      prodEnv("general", { USDT_SEND_PRODUCTION_CLEARING_RESERVE_MIN: "1.005" }),
      PROD_RUNTIME,
    ],
    [
      "no clearing account",
      prodEnv("general", { USDT_SEND_PRODUCTION_CLEARING_ACCOUNT_ID: "" }),
      PROD_RUNTIME,
    ],
    [
      "another clearing account",
      prodEnv("pilot", { USDT_SEND_PRODUCTION_CLEARING_ACCOUNT_ID: "clearing-2" }),
      PROD_RUNTIME,
    ],
    [
      "private quotes without destinations",
      prodEnv("private-quote", { USDT_SEND_PRODUCTION_QUOTE_DESTINATIONS: "" }),
      PROD_RUNTIME,
    ],
  ])("stays off with %s", (_n, env, runtime) => {
    expect(resolveProductionUsdtSend(env, runtime, PERMIT_NOW)).toBeNull()
  })

  it.each([
    ["not JSON", "{"],
    ["two pilots", JSON.stringify([prodPilotJson, prodPilotJson])],
    ["extra key", JSON.stringify({ ...prodPilotJson, second: "x" })],
    ["missing key", JSON.stringify({ ...prodPilotJson, total: undefined })],
    [
      "the TEST permit kind",
      JSON.stringify({ ...prodPilotJson, kind: "flash-usdt-send-single-test-permit:v1" }),
    ],
    ["a TEST environment", JSON.stringify({ ...prodPilotJson, environment: "test" })],
    [
      "a sandbox IBEX environment",
      JSON.stringify({ ...prodPilotJson, ibexEnvironment: "sandbox" }),
    ],
    ["amount not 1.00", JSON.stringify({ ...prodPilotJson, amount: "1.01" })],
    ["ceiling above 1.25", JSON.stringify({ ...prodPilotJson, maxTotal: "1.26" })],
    ["ceiling alone", JSON.stringify({ ...prodPilotJson, total: "" })],
    [
      "bound total above the ceiling",
      JSON.stringify({ ...prodPilotJson, total: "1.26" }),
    ],
    ["bound total not above amount", JSON.stringify({ ...prodPilotJson, total: "1.00" })],
    [
      "long expiry",
      JSON.stringify({ ...prodPilotJson, expiresAt: "2026-12-03T12:00:01Z" }),
    ],
    [
      "clearing is the wallet",
      JSON.stringify({ ...prodPilotJson, clearingAccountId: WALLET }),
    ],
    ["digest of other terms", JSON.stringify({ ...prodPilotJson, address: ADDRESS_2 })],
  ])("refuses a malformed pilot (%s)", (_n, raw) => {
    expect(resolveProd(prodEnv("pilot", { USDT_SEND_PRODUCTION_PILOT: raw }))).toBeNull()
  })

  it("the TEST pilot never resolves on production IBEX, permit or not", () => {
    const testEnv = {
      USDT_SEND_MODE: "test-pilot",
      USDT_SEND_LIVE_ENVIRONMENT: "test",
      USDT_SEND_LIVE_STAGE: "quote-only",
      USDT_SEND_LIVE_ACCOUNTS: ACCOUNT,
      USDT_SEND_LIVE_WALLETS: WALLET,
      USDT_SEND_LIVE_DESTINATIONS: ADDRESS,
      USDT_SEND_LIVE_MARGIN: "0",
      USDT_SEND_LIVE_MAX_TOTAL: "25",
      USDT_SEND_LIVE_DAILY_MAX: "60",
    }
    expect(resolveLivePilot(testEnv, { ibexEnvironment: "sandbox" })).not.toBeNull()
    expect(resolveLivePilot(testEnv, PROD_RUNTIME)).toBeNull()
    expect(resolveProd(testEnv)).toBeNull()
  })
})

describe("production pilot: one exact transfer", () => {
  it("is quotable before any approval: exact terms delivered, nothing moved", async () => {
    const env = prodSetup("pilot")
    expect((await env.svc.capability(ACCOUNT)).unavailableReason).toBeNull()
    const q = await quoteOne(env)
    expect([q.amountMicro, q.feeMicro, q.totalMicro]).toEqual([
      "1000000",
      "180000",
      "1180000",
    ])
    expect(q.live).toMatchObject({
      environment: "production",
      stage: "funded",
      marginMicro: "10000",
      approvalDigest: PROD_DIGEST,
      permitId: "prod-pilot-1",
      clearingAccountId: CLEARING,
      production: {
        stage: "pilot",
        maxTotalMicro: "1250000",
        acceptanceRef: ACCEPTED.ref,
      },
    })
    expect(env.eligible).toHaveBeenCalledWith(ACCOUNT, WALLET)
    expect([env.ibex.calls.mint, env.ibex.calls.pay, env.ibex.calls.sendCrypto]).toEqual([
      [],
      [],
      [],
    ])
    expect(env.store.sends.size).toBe(0)
  })

  it("the customer's approval collects exactly T, verifies both legs, pays out exactly A once", async () => {
    const env = prodSetup("pilot")
    const q = await quoteOne(env)
    const s = await env.svc.submit(ACCOUNT, { quoteId: q.id, idempotencyKey: KEY })
    expect(s.status).toBe("PENDING")
    expect(env.authorize).toHaveBeenCalledWith(ACCOUNT, WALLET, 1_180_000n)
    expect(env.ibex.calls.mint).toEqual([
      { accountId: CLEARING, amountMicro: 1_180_000n },
    ])
    expect(env.ibex.calls.mark).toEqual([
      {
        hash: s.live!.collect!.hash,
        senderWalletId: WALLET,
        recipientWalletId: CLEARING,
      },
    ])
    expect(env.ibex.calls.pay).toEqual([
      { fromAccountId: WALLET, bolt11: s.live!.collect!.bolt11 },
    ])
    expect(env.ibex.calls.sendCrypto).toEqual([
      {
        fromAccountId: CLEARING,
        sendInfoId: q.live!.sendInfoId,
        amountMicro: 1_000_000n,
      },
    ])
    expect(env.ibex.balances.get(WALLET)).toBe(100_000_000n - 1_180_000n)
    expect(s.live!.collect).toMatchObject({
      debitTransactionId: expect.any(String),
      creditTransactionId: expect.any(String),
    })
    const approved = s.live!.evidence!.find((e) => e.kind === "approved")!
    expect(approved).toMatchObject({ sha256: PROD_DIGEST, ref: "prod-pilot-1" })
    expect(approved.detail).toContain("production_pilot owner-go-prod-unit")
    expect(approved.detail).toContain(`customer_approved_quote ${q.id}`)
    expect(approved.detail).toContain("same-org-internal-zero-fee-usdt-invoice")
    // Replay of the same approval: the stored record, no money moves.
    expect(
      (await env.svc.submit(ACCOUNT, { quoteId: q.id, idempotencyKey: KEY })).id,
    ).toBe(s.id)
    expect(env.ibex.calls.pay.length).toBe(1)
    // COMPLETED only with the finalized on-chain credit of exactly A.
    env.ibex.ctl.sendStatus = "completed"
    env.advance(5_000)
    const done = await env.svc.advance(ACCOUNT, s.id)
    expect(done.status).toBe("COMPLETED")
    expect(env.chainCalls).toEqual([
      expect.objectContaining({ address: ADDRESS, amountMicro: 1_000_000n }),
    ])
    expect(storedApprovalMatches(done)).toBe(true)
    expect(env.ibex.calls.sendCrypto.length).toBe(1)
  })

  it("concurrent approvals of two fresh quotes: one transfer", async () => {
    const env = prodSetup("pilot")
    const q1 = await quoteOne(env)
    const q2 = await quoteOne(env)
    const results = await Promise.allSettled([
      env.svc.submit(ACCOUNT, { quoteId: q1.id, idempotencyKey: KEY }),
      env.make().submit(ACCOUNT, { quoteId: q2.id, idempotencyKey: KEY2 }),
    ])
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1)
    expect(env.store.sends.size).toBe(1)
    expect(env.ibex.calls.pay.length).toBe(1)
    expect(env.ibex.calls.sendCrypto.length).toBe(1)
  })

  it("after completion and a re-deployment of the same terms, never a second transfer", async () => {
    const env = prodSetup("pilot")
    const q = await quoteOne(env)
    const s = await env.svc.submit(ACCOUNT, { quoteId: q.id, idempotencyKey: KEY })
    env.ibex.ctl.sendStatus = "completed"
    env.advance(5_000)
    expect((await env.svc.advance(ACCOUNT, s.id)).status).toBe("COMPLETED")
    env.pol.production = {
      ...env.pol.production!,
      pilot: prodPilotOf({ id: "prod-pilot-2" }),
    }
    const restarted = env.make()
    expect(await code(quoteOne({ ...env, svc: restarted }))).toBe("UNAVAILABLE")
    expect(env.events()).toContain("pilot_destination_not_fresh")
    expect(env.ibex.calls.pay.length).toBe(1)
    expect(env.ibex.calls.sendCrypto.length).toBe(1)
  })

  it("the durable pilot digest alone refuses a second transfer", async () => {
    const env = prodSetup("pilot")
    // An earlier row under the same pilot terms (to another address record, so
    // the freshness check passes and only the unique digest can refuse).
    env.store.sends.set("prior", {
      id: "prior",
      accountId: ACCOUNT,
      walletId: WALLET,
      simulated: false,
      quoteId: "prior-quote",
      idempotencyKey: "prior-key-0000000000",
      address: OTHER_ADDRESS,
      amountMicro: "1000000",
      feeMicro: "180000",
      totalMicro: "1180000",
      status: "FAILED",
      createdAt: PERMIT_NOW,
      updatedAt: PERMIT_NOW,
      live: {
        stage: "funded",
        environment: "production",
        sendInfoId: "si-prior",
        estimateMicro: "167572",
        estimateText: "0.167572",
        estimateCurrencyId: 29,
        estimateSha256: "0".repeat(64),
        estimateBody: "",
        marginMicro: "10000",
        approvalDigest: PROD_DIGEST,
      },
    })
    const q = await quoteOne(env)
    expect(
      await code(env.svc.submit(ACCOUNT, { quoteId: q.id, idempotencyKey: KEY })),
    ).toBe("UNAVAILABLE")
    expect(env.events()).toContain("approval_already_used")
    expect([env.ibex.calls.mint, env.ibex.calls.pay]).toEqual([[], []])
  })

  it("above the 1.25 threshold: refused before anything is offered or debited", async () => {
    const env = prodSetup("pilot")
    env.ibex.ctl.estimate = feeBody("0.25") // F 0.26, T 1.26
    expect(await code(quoteOne(env))).toBe("ABOVE_MAXIMUM")
    expect(env.events()).toContain("above_threshold_refused")
    expect(await code(quoteOne(env, "2.00"))).toBe("ABOVE_MAXIMUM")
    expect(await code(quoteOne(env, "1.01"))).toBe("UNAVAILABLE")
    env.ibex.ctl.estimate = feeBody("0.24") // F 0.25, T exactly 1.25
    expect(await code(quoteOne(env))).toBe("UNAVAILABLE") // within ceiling, different approved total
    expect(env.store.sends.size).toBe(0)
    expect(env.ibex.calls.mint).toEqual([])
  })

  it("only its one account, wallet and fresh destination", async () => {
    const env = prodSetup("pilot")
    expect(
      await code(
        env.svc.createQuote(ACCOUNT, {
          walletId: WALLET,
          address: ADDRESS_2,
          amount: "1.00",
        }),
      ),
    ).toBe("UNAVAILABLE")
    expect((await env.svc.capability("acct-other")).unavailableReason).toBe("DISABLED")
    // A destination that already received a Flash send is not fresh.
    env.store.sends.set("old", { id: "old", simulated: false, address: ADDRESS } as Send)
    expect(await code(quoteOne(env))).toBe("UNAVAILABLE")
    expect(env.events()).toContain("pilot_destination_not_fresh")
    // A store that cannot tell fails closed.
    const blind = prodSetup("pilot")
    delete (blind.store as Partial<LiveSendStore>).hasSendToAddress
    expect(await code(quoteOne(blind))).toBe("UNAVAILABLE")
  })

  it("an exact total bound after a private quote: only a fresh quote on those terms", async () => {
    const env = prodSetup("private-quote")
    const preview = await quoteOne(env)
    expect(preview.totalMicro).toBe("1180000")
    expect(preview.live).toMatchObject({
      environment: "production",
      stage: "quote-only",
      production: { stage: "private-quote" },
    })
    expect(preview.live!.approvalDigest).toBeUndefined()
    expect(
      await code(env.svc.submit(ACCOUNT, { quoteId: preview.id, idempotencyKey: KEY })),
    ).toBe("UNAVAILABLE")
    // The owner binds T = 1.18 and deploys the pilot.
    const bound = prodPilotOf({
      boundTotalMicro: 1_180_000n,
      approvalDigest: BOUND_DIGEST,
    })
    Object.assign(env.pol, prodPolicy("pilot", {}, bound))
    const pilotSvc = env.make()
    expect(
      await code(pilotSvc.submit(ACCOUNT, { quoteId: preview.id, idempotencyKey: KEY })),
    ).toBe("UNAVAILABLE")
    expect(env.events()).toContain("preview_quote_refused")
    env.ibex.ctl.estimate = feeBody("0.20") // the fee moved: T would be 1.21
    expect(await code(quoteOne({ ...env, svc: pilotSvc }))).toBe("UNAVAILABLE")
    expect(env.events()).toContain("pilot_terms_refused")
    env.ibex.ctl.estimate = feeBody("0.167572")
    const fresh = await quoteOne({ ...env, svc: pilotSvc })
    expect([fresh.totalMicro, fresh.live!.approvalDigest]).toEqual([
      "1180000",
      BOUND_DIGEST,
    ])
    const s = await pilotSvc.submit(ACCOUNT, { quoteId: fresh.id, idempotencyKey: KEY2 })
    expect(s.status).toBe("PENDING")
    expect(env.ibex.calls.pay.length).toBe(1)
  })

  it("never reuses a stale quote or one priced under another deployment", async () => {
    const env = prodSetup("pilot")
    const q = await quoteOne(env)
    env.advance(121_000)
    expect(
      await code(env.svc.submit(ACCOUNT, { quoteId: q.id, idempotencyKey: KEY })),
    ).toBe("QUOTE_EXPIRED")
    const q2 = await quoteOne(env)
    env.pol.production = {
      ...env.pol.production!,
      pilot: prodPilotOf({ id: "prod-pilot-2" }),
    }
    expect(
      await code(env.make().submit(ACCOUNT, { quoteId: q2.id, idempotencyKey: KEY2 })),
    ).toBe("UNAVAILABLE")
    expect(env.events()).toContain("pilot_terms_refused")
    expect(env.ibex.calls.mint).toEqual([])
  })

  it("on expiry stops new quotes; its approved send still reconciles", async () => {
    const env = prodSetup(
      "pilot",
      {},
      {
        pilot: prodPilotOf({ expiresAt: new Date(PERMIT_NOW.getTime() + 60_000) }),
      },
    )
    const s = await env.svc.submit(ACCOUNT, {
      quoteId: (await quoteOne(env)).id,
      idempotencyKey: KEY,
    })
    expect(s.status).toBe("PENDING")
    env.advance(10 * 60_000)
    expect(await code(quoteOne(env))).toBe("UNAVAILABLE")
    expect(env.events()).toContain("production_closed")
    env.ibex.ctl.sendStatus = "completed"
    expect((await env.svc.advance(ACCOUNT, s.id)).status).toBe("COMPLETED")
  })
})

describe("production: funding evidence, reserve, fees and the kill switch", () => {
  it("a debit that is not exactly T stays Checking and never pays out", async () => {
    const env = prodSetup("pilot")
    env.ibex.ctl.payMode = "drift"
    const s = await env.svc.submit(ACCOUNT, {
      quoteId: (await quoteOne(env)).id,
      idempotencyKey: KEY,
    })
    expect(s.status).toBe("UNCERTAIN")
    expect(s.live!.followUp).toBe("collect_evidence_mismatch")
    env.advance(10 * 60_000)
    expect((await env.svc.advance(ACCOUNT, s.id)).status).toBe("UNCERTAIN")
    expect(env.ibex.calls.pay.length).toBe(1)
    expect(env.ibex.calls.sendCrypto).toEqual([])
  })

  it("unknown funding evidence stays Checking; never paid twice, never paid out", async () => {
    const env = prodSetup("pilot")
    // The pay reply is lost and the payer's own debit row cannot be found:
    // the clearing credit alone never proves the customer's debit.
    env.ibex.ctl.payMode = "lost"
    env.ibex.port.findPayerDebit = async () => null
    const s = await env.svc.submit(ACCOUNT, {
      quoteId: (await quoteOne(env)).id,
      idempotencyKey: KEY,
    })
    expect(s.status).toBe("COLLECTING")
    env.advance(LIVE_STALE_MS + 1_000)
    expect((await env.svc.advance(ACCOUNT, s.id)).status).toBe("UNCERTAIN")
    env.advance(10 * 60_000)
    expect((await env.svc.advance(ACCOUNT, s.id)).status).toBe("UNCERTAIN")
    expect(env.ibex.calls.pay.length).toBe(1)
    expect(env.ibex.calls.sendCrypto).toEqual([])
  })

  it("a lost payout reply stays Checking and is never resubmitted", async () => {
    const env = prodSetup("pilot")
    env.ibex.ctl.sendMode = "lost"
    env.ibex.ctl.recipient = "none" // IBEX does not name the send-info
    const s = await env.svc.submit(ACCOUNT, {
      quoteId: (await quoteOne(env)).id,
      idempotencyKey: KEY,
    })
    expect(s.status).toBe("UNCERTAIN")
    env.advance(RECOVERY_POLL_MS + 1_000)
    const r = await env.svc.advance(ACCOUNT, s.id)
    expect(r.status).toBe("UNCERTAIN")
    expect(r.live!.followUp).toMatch(/^dispatch_unresolved:/)
    expect(env.ibex.calls.sendCrypto.length).toBe(1)
    expect(r.live!.refund).toBeUndefined()
  })

  it("verifies the clearing reserve before the customer is debited", async () => {
    const env = prodSetup("pilot")
    env.ibex.balances.set(CLEARING, 5_500_000n) // below A + 5.00 reserve
    const q = await quoteOne(env)
    expect(
      await code(env.svc.submit(ACCOUNT, { quoteId: q.id, idempotencyKey: KEY })),
    ).toBe("TEMPORARILY_UNAVAILABLE")
    expect(env.events()).toContain("clearing_reserve_low")
    expect([env.ibex.calls.mint, env.ibex.calls.pay]).toEqual([[], []])
    expect(env.store.sends.size).toBe(0)
    // Nothing was reserved: replenished, a fresh quote proceeds.
    env.ibex.balances.set(CLEARING, 50_000_000n)
    const q2 = await quoteOne(env)
    expect(
      (await env.svc.submit(ACCOUNT, { quoteId: q2.id, idempotencyKey: KEY2 })).status,
    ).toBe("PENDING")
  })

  it("Flash absorbs a fee overrun; the customer is debited exactly T", async () => {
    const env = prodSetup("pilot")
    env.ibex.ctl.networkFee = 0.5
    const s = await env.svc.submit(ACCOUNT, {
      quoteId: (await quoteOne(env)).id,
      idempotencyKey: KEY,
    })
    env.ibex.ctl.sendStatus = "completed"
    env.advance(5_000)
    const done = await env.svc.advance(ACCOUNT, s.id)
    expect(done.status).toBe("COMPLETED")
    expect(done.live!.feeVarianceMicro).toBe("-320000")
    expect(env.events()).toContain("fee_overrun")
    expect(env.ibex.balances.get(WALLET)).toBe(100_000_000n - 1_180_000n)
  })

  it("kill switch: no quote and no payout; status and reconciliation continue", async () => {
    const env = prodSetup("pilot")
    const s = await env.svc.submit(ACCOUNT, {
      quoteId: (await quoteOne(env)).id,
      idempotencyKey: KEY,
    })
    // A collected row awaiting payout (same terms; synthetic copy).
    const held = structuredClone(env.store.sends.get(s.id)!)
    held.id = "held-1"
    held.status = "COLLECTED"
    held.providerTransactionId = undefined
    held.live!.sendInfoId = "si-held"
    held.live!.openLock = "d".repeat(64)
    env.store.sends.set(held.id, held)
    env.pol.killed = true
    const killed = env.make()
    expect(await code(quoteOne({ ...env, svc: killed }))).toBe("UNAVAILABLE")
    expect((await killed.capability(ACCOUNT)).unavailableReason).toBe("DISABLED")
    expect((await killed.get(ACCOUNT, s.id)).id).toBe(s.id)
    env.advance(5_000)
    expect((await killed.advance(ACCOUNT, held.id)).status).toBe("COLLECTED")
    expect(env.events()).toContain("dispatch_held")
    expect(env.ibex.calls.sendCrypto.length).toBe(1)
    env.ibex.ctl.sendStatus = "completed"
    expect((await killed.advance(ACCOUNT, s.id)).status).toBe("COMPLETED")
  })
})

describe("production general: eligible wallets, per-account daily gross cap", () => {
  const ACCOUNT2 = "acct-2"
  const WALLET2 = "usdt-wallet-2"
  const generalSetup = () => {
    const env = prodSetup(
      "general",
      {},
      {
        deps: {
          usdtWalletOf: async (a: string) =>
            a === ACCOUNT ? WALLET : a === ACCOUNT2 ? WALLET2 : undefined,
        },
      },
    )
    env.ibex.balances.set(WALLET2, 100_000_000n)
    const send = async (
      account: string,
      wallet: string,
      address: string,
      amount: string,
      key: string,
    ) => {
      const q = await env.svc.createQuote(account, { walletId: wallet, address, amount })
      return env.svc.submit(account, { quoteId: q.id, idempotencyKey: key })
    }
    return { ...env, send }
  }

  it("caps each account's UTC day at 5.00 gross, fees included", async () => {
    const env = generalSetup()
    expect((await env.send(ACCOUNT, WALLET, ADDRESS, "2.00", KEY)).status).toBe("PENDING")
    expect((await env.send(ACCOUNT, WALLET, OTHER_ADDRESS, "2.00", KEY2)).status).toBe(
      "PENDING",
    )
    // 2.18 + 2.18 + 1.18 = 5.54 > 5.00 (the amounts alone would be 5.00).
    expect(
      await code(env.send(ACCOUNT, WALLET, ADDRESS_2, "1.00", "key-third-000000001")),
    ).toBe("ABOVE_MAXIMUM")
    expect(env.events()).toContain("cap_refused")
    expect(env.ibex.calls.pay.length).toBe(2)
    // Another account has its own cap.
    expect(
      (await env.send(ACCOUNT2, WALLET2, ADDRESS_3, "2.00", "key-other-000000001"))
        .status,
    ).toBe("PENDING")
    // The next UTC day starts afresh.
    env.advance(24 * 60 * 60_000)
    expect(
      (await env.send(ACCOUNT, WALLET, ADDRESS_2, "1.00", "key-next-0000000001")).status,
    ).toBe("PENDING")
  })

  it("refuses a single send above the cap before anything is offered", async () => {
    const env = generalSetup()
    expect(
      await code(
        env.svc.createQuote(ACCOUNT, {
          walletId: WALLET,
          address: ADDRESS,
          amount: "4.90",
        }),
      ),
    ).toBe("ABOVE_MAXIMUM")
    expect(env.store.sends.size).toBe(0)
  })

  it("each approval is its own quote's digest; margin 0.01 on the estimate", async () => {
    const env = generalSetup()
    const q1 = await env.svc.createQuote(ACCOUNT, {
      walletId: WALLET,
      address: ADDRESS,
      amount: "2.00",
    })
    const q2 = await env.svc.createQuote(ACCOUNT, {
      walletId: WALLET,
      address: ADDRESS,
      amount: "2.00",
    })
    expect([q1.feeMicro, q1.live!.marginMicro, q1.live!.production!.stage]).toEqual([
      "180000",
      "10000",
      "general",
    ])
    expect(q1.live!.approvalDigest).not.toBe(q2.live!.approvalDigest)
  })

  it("only eligible wallets; never the clearing account; no eligibility check wired: nothing", async () => {
    const ineligible = prodSetup("general", {}, { eligible: async () => false })
    expect((await ineligible.svc.capability(ACCOUNT)).unavailableReason).toBe("DISABLED")
    expect(await code(quoteOne(ineligible))).toBe("UNAVAILABLE")
    expect(ineligible.ibex.calls.sendInfo).toEqual([])
    const clearing = prodSetup("general", { clearingAccountId: WALLET })
    expect(await code(quoteOne(clearing))).toBe("UNAVAILABLE")
    const unwired = setup(prodPolicy("general"))
    expect(await code(quoteOne(unwired))).toBe("UNAVAILABLE")
    expect(unwired.ibex.calls.sendInfo).toEqual([])
  })

  it("no escalation: a stage approves only quotes priced in that stage", async () => {
    const env = prodSetup("pilot")
    const q = await quoteOne(env)
    Object.assign(env.pol, prodPolicy("general"))
    expect(
      await code(env.make().submit(ACCOUNT, { quoteId: q.id, idempotencyKey: KEY })),
    ).toBe("UNAVAILABLE")
    expect(env.events()).toContain("pilot_terms_refused")
    expect(env.ibex.calls.mint).toEqual([])
  })

  it("private quotes and a pilot without the acceptance never move money; no worker runs", async () => {
    const pq = prodSetup("private-quote")
    const w = usdtSendLiveWorker({ service: pq.svc, store: pq.store, policy: pq.pol })
    expect(await w.runDue()).toEqual({ claimed: 0, advanced: 0, errors: 0 })
    const locked = prodSetup("pilot", {
      production: {
        stage: "pilot",
        acceptance: null,
        pilot: prodPilotOf(),
        accountDailyCapMicro: 1_250_000n,
      },
    })
    expect(productionMovesMoney(locked.pol)).toBe(false)
    const q = await quoteOne(locked)
    expect(q.live!.stage).toBe("quote-only")
    expect(
      await code(locked.svc.submit(ACCOUNT, { quoteId: q.id, idempotencyKey: KEY })),
    ).toBe("UNAVAILABLE")
    expect(locked.ibex.calls.mint).toEqual([])
  })
})

describe("production and TEST rows never cross", () => {
  it("production holds a TEST row: no provider call, not readable, webhook ignored", async () => {
    const testEnv = setup()
    const { s } = await approvedSend(testEnv, "1.00")
    const env = prodSetup("general")
    env.store.sends.set(s.id, structuredClone(testEnv.store.sends.get(s.id)!))
    env.advance(5_000)
    expect((await env.svc.advance(ACCOUNT, s.id)).status).toBe(s.status)
    expect(env.events()).toContain("environment_hold")
    expect(env.ibex.calls.detail).toEqual([])
    expect(await code(env.svc.get(ACCOUNT, s.id))).toBe("NOT_FOUND")
    expect(await env.svc.list(ACCOUNT)).toEqual([])
    expect(
      await env.svc.recordHubSignal({
        transactionId: s.providerTransactionId!,
        sendInfoId: s.live!.sendInfoId,
        webhookId: "w-1",
      }),
    ).toBe("ignored")
  })

  it("TEST (broad gates open) holds a production row and never approves a production quote", async () => {
    const p = prodSetup("pilot")
    const q = await quoteOne(p)
    const ps = await p.svc.submit(ACCOUNT, { quoteId: q.id, idempotencyKey: KEY })
    const t = setup()
    t.store.sends.set(ps.id, structuredClone(p.store.sends.get(ps.id)!))
    t.advance(5_000)
    expect((await t.svc.advance(ACCOUNT, ps.id)).status).toBe("PENDING")
    expect(t.events()).toContain("environment_hold")
    expect(t.ibex.calls.detail).toEqual([])
    // A production-priced quote presented to a TEST deployment.
    const q2 = { ...structuredClone(q), id: "prod-quote-x" }
    await t.store.insertQuote(q2)
    t.pol.approvedDigests.add(q2.live!.approvalDigest!)
    expect(
      await code(t.svc.submit(ACCOUNT, { quoteId: q2.id, idempotencyKey: KEY2 })),
    ).toBe("UNAVAILABLE")
    expect(t.events()).toContain("environment_mismatch")
    expect(t.ibex.calls.mint).toEqual([])
  })

  it("stored approvals verify from their own terms; tampering or relabelling refuses", async () => {
    const env = prodSetup("pilot")
    const s = await env.svc.submit(ACCOUNT, {
      quoteId: (await quoteOne(env)).id,
      idempotencyKey: KEY,
    })
    const row = env.store.sends.get(s.id)!
    expect(storedApprovalMatches(row)).toBe(true)
    // The pilot digest binds its terms and ceiling (the exact total is the
    // quote's, checked against IBEX's debit and credit of T).
    expect(storedApprovalMatches({ ...row, address: OTHER_ADDRESS })).toBe(false)
    expect(storedApprovalMatches({ ...row, totalMicro: "1260000" })).toBe(false)
    expect(storedApprovalMatches({ ...row, walletId: "usdt-wallet-9" })).toBe(false)
    const t = setup()
    const { s: ts } = await approvedSend(t)
    expect(storedApprovalMatches(ts)).toBe(true)
    expect(
      storedApprovalMatches({ ...ts, live: { ...ts.live!, environment: "production" } }),
    ).toBe(false)
  })
})

describe("production rollout gates", () => {
  it.each(["recovery", "private-quote"] as const)(
    "refuses to start collection for a previously quoted pilot during %s",
    async (stage) => {
      const env = prodSetup("pilot")
      const quote = await quoteOne(env)
      const closed =
        stage === "recovery"
          ? resolveProductionRecovery(
              { USDT_SEND_PRODUCTION_CLEARING_ACCOUNT_ID: CLEARING },
              PROD_RUNTIME,
            )!
          : prodPolicy("private-quote")
      Object.assign(env.pol, closed)
      await expect(
        env.make().submit(ACCOUNT, { quoteId: quote.id, idempotencyKey: KEY }),
      ).rejects.toThrow()
      expect(env.ibex.calls.mint).toEqual([])
      expect(env.ibex.calls.pay).toEqual([])
      expect(env.ibex.calls.sendCrypto).toEqual([])
    },
  )

  it("continues a dispatched payment after admissions are turned off", async () => {
    const env = prodSetup("pilot")
    const quote = await quoteOne(env)
    const send = await env.svc.submit(ACCOUNT, { quoteId: quote.id, idempotencyKey: KEY })
    expect(send.status).toBe("PENDING")
    const rollback = resolveProductionRecovery(
      { USDT_SEND_PRODUCTION_CLEARING_ACCOUNT_ID: CLEARING },
      PROD_RUNTIME,
    )!
    Object.assign(env.pol, rollback)
    const service = env.make()
    expect(await code(quoteOne({ ...env, svc: service }))).toBe("UNAVAILABLE")
    env.ibex.ctl.sendStatus = "completed"
    env.advance(5000)
    expect((await service.advance(ACCOUNT, send.id)).status).toBe("COMPLETED")
    expect(env.ibex.calls.sendCrypto).toHaveLength(1)
    expect(env.ibex.calls.pay).toHaveLength(1)
  })

  it("opens general admission only for a completed pilot and its independently posted self-credit", async () => {
    const env = prodSetup("pilot")
    const quote = await quoteOne(env)
    const send = await env.svc.submit(ACCOUNT, { quoteId: quote.id, idempotencyKey: KEY })
    env.ibex.ctl.sendStatus = "completed"
    env.advance(5000)
    const done = await env.svc.advance(ACCOUNT, send.id)
    expect(done.status).toBe("COMPLETED")
    const e = {
      accountId: ACCOUNT,
      sendId: done.id,
      receiveWalletId: WALLET,
      receiveTransactionId: "receive-tx",
    }
    const general = { ...env.pol, ...prodPolicy("general") }
    const deps = {
      getSend: jest.fn(async () => done),
      isCustomerWallet: jest.fn(async () => false),
      transactionDetails: jest.fn(async () => ({
        id: e.receiveTransactionId,
        accountId: WALLET,
        currencyId: 29,
        transactionTypeId: 9,
        status: "completed",
        amount: 1,
      })),
      transactionNetworkId: jest.fn(async () => done.txHash),
    }
    expect(await productionAdmitted(general, deps)).toBe(false)
    const proven = {
      ...general,
      production: { ...general.production!, pilotEvidence: e },
    }
    expect(await productionAdmitted(proven, deps)).toBe(true)
    expect(
      await productionAdmitted(proven, {
        ...deps,
        transactionNetworkId: async () => "0x" + "c".repeat(64),
      }),
    ).toBe(false)
    expect(
      await productionAdmitted(proven, { ...deps, transactionDetails: async () => null }),
    ).toBe(false)
    expect(
      await productionAdmitted(proven, {
        ...deps,
        getSend: async () => ({ ...done, status: "PENDING" }),
      }),
    ).toBe(false)
  })
})
