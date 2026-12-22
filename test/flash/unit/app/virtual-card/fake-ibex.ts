import { CashLegDeps } from "@app/virtual-card/load/cash-leg"
import { USDAmount, USDTAmount, WalletCurrency } from "@domain/shared"

// An in-memory IBEX for the card load tests. Balances are held in micro dollars
// (1 cent = 10000), so a USDT wallet can hold fractions of a cent.

export type FakePay =
  | "failed"
  | "pending"
  | "rateLimited"
  | "throwAfterPaying"
  | "throwBeforePaying"

type FakeWallet = {
  id: WalletId
  accountId: AccountId
  currency: "USD" | "USDT"
  micros: number
}

type FakeInvoice = {
  hash: string
  bolt11: string
  destination: WalletId
  currency: string
  micros: number
  memo: string
  expiresAtMs: number
  paid: boolean
  purged: boolean
}

export type FakeIbex = CashLegDeps & {
  addWallet: (wallet: {
    id: string
    accountId: string
    currency: "USD" | "USDT"
    cents: number
  }) => void
  setMicros: (walletId: string, micros: number) => void
  cents: (walletId: string) => number
  setRoute: (route: "usdt" | "legacy_usd" | Error) => void
  setBankOwner: (walletId: string) => void
  nextPay: (kind: FakePay) => void
  nextMint: (kind: "throw") => void
  nextCheck: (kind: "throw" | "notFound") => void
  purge: (hash: string) => void
  setNow: (date: Date) => void
  invoices: () => FakeInvoice[]
  counts: { mints: number; pays: number }
}

const MICROS_PER_CENT = 10000
const EXPIRY_MS = 60 * 1000
const SETTLED = 1
const OPEN = 0

const httpError = (httpCode: number, message: string): Error =>
  Object.assign(new Error(message), { httpCode })

export const createFakeIbex = (): FakeIbex => {
  const wallets = new Map<string, FakeWallet>()
  const invoices = new Map<string, FakeInvoice>()
  const pays: FakePay[] = []
  let mintFailure: "throw" | undefined
  let checkFailure: "throw" | "notFound" | undefined
  let route: "usdt" | "legacy_usd" | Error = "usdt"
  let bankOwner = "" as WalletId
  let nowMs = Date.parse("2026-12-11T12:00:00.000Z")
  let invoiceCounter = 0
  let txCounter = 0
  const counts = { mints: 0, pays: 0 }

  const microsOf = (amount: USDAmount | USDTAmount): number =>
    amount instanceof USDTAmount
      ? Number(amount.asSmallestUnits())
      : Math.round(Number(amount.asCents(6)) * MICROS_PER_CENT)

  const addInvoice: CashLegDeps["addInvoice"] = async ({ accountId, amount, memo }) => {
    counts.mints += 1
    if (mintFailure === "throw") {
      mintFailure = undefined
      throw new Error("mint failed")
    }
    const destination = wallets.get(accountId)
    if (destination === undefined) return httpError(404, "Account not found")
    invoiceCounter += 1
    const hash = invoiceCounter.toString(16).padStart(64, "a")
    const bolt11 = `lnbcfakeinvoice${invoiceCounter}x${hash}`
    invoices.set(hash, {
      hash,
      bolt11,
      destination: destination.id,
      currency: amount.currencyCode,
      micros: microsOf(amount),
      memo,
      expiresAtMs: nowMs + EXPIRY_MS,
      paid: false,
      purged: false,
    })
    return { invoice: { bolt11, hash } }
  }

  const transferable = (
    payer: FakeWallet | undefined,
    invoice: FakeInvoice | undefined,
  ) =>
    payer !== undefined &&
    invoice !== undefined &&
    !invoice.paid &&
    !invoice.purged &&
    nowMs < invoice.expiresAtMs &&
    payer.currency === invoice.currency &&
    payer.micros >= invoice.micros

  const move = (payer: FakeWallet, invoice: FakeInvoice): string => {
    const destination = wallets.get(invoice.destination) as FakeWallet
    payer.micros -= invoice.micros
    destination.micros += invoice.micros
    invoice.paid = true
    txCounter += 1
    return `ibex-tx-${txCounter}`
  }

  const payInvoice: CashLegDeps["payInvoice"] = async ({
    accountId,
    invoice: bolt11,
  }) => {
    counts.pays += 1
    const behaviour = pays.shift()
    const payer = wallets.get(accountId)
    const invoice = [...invoices.values()].find((i) => i.bolt11 === bolt11)
    if (behaviour === "rateLimited") return httpError(429, "Too Many Requests")
    if (behaviour === "throwBeforePaying") throw new Error("socket hang up")
    if (behaviour === "failed") {
      return { transaction: { payment: { statusId: 3, failureId: 1 } } }
    }
    if (!transferable(payer, invoice)) {
      return httpError(400, "The invoice cannot be paid")
    }
    const id = move(payer as FakeWallet, invoice as FakeInvoice)
    if (behaviour === "throwAfterPaying") throw new Error("socket hang up")
    if (behaviour === "pending") return { transaction: { id, payment: { statusId: 1 } } }
    return { transaction: { id, payment: { statusId: 2 } } }
  }

  const invoiceFromHash: CashLegDeps["invoiceFromHash"] = async (paymentHash) => {
    const failure = checkFailure
    checkFailure = undefined
    if (failure === "throw") throw new Error("check failed")
    const invoice = invoices.get(paymentHash)
    if (failure === "notFound" || invoice === undefined || invoice.purged) {
      return httpError(404, "Invoice not found")
    }
    return { state: { id: invoice.paid ? SETTLED : OPEN } }
  }

  const getBalance: CashLegDeps["getBalance"] = async ({ walletId, currency }) => {
    const wallet = wallets.get(walletId)
    if (wallet === undefined) return httpError(404, "Account not found")
    if (currency === WalletCurrency.Usdt) {
      return USDTAmount.smallestUnits(String(wallet.micros))
    }
    return USDAmount.cents(String(Math.floor(wallet.micros / MICROS_PER_CENT)))
  }

  // As cashout-routing does: legacy_usd returns the requested wallet unchanged with the
  // bank-owner wallet; usdt picks both USDT wallets itself.
  const resolveSelection: CashLegDeps["resolveSelection"] = async ({
    accountId,
    requestedUserWalletId,
    bankOwnerUsdWalletId,
  }) => {
    if (route instanceof Error) return route
    if (route === "legacy_usd") {
      return {
        route,
        userWalletId: requestedUserWalletId,
        flashWalletId: bankOwnerUsdWalletId,
      }
    }
    const owner = wallets.get(bankOwnerUsdWalletId)
    const userUsdt = [...wallets.values()].find(
      (w) => w.accountId === accountId && w.currency === "USDT",
    )
    const ownerUsdt = [...wallets.values()].find(
      (w) => w.accountId === owner?.accountId && w.currency === "USDT",
    )
    if (userUsdt === undefined || ownerUsdt === undefined) {
      return new Error("No USDT wallet")
    }
    return { route, userWalletId: userUsdt.id, flashWalletId: ownerUsdt.id }
  }

  const view = (w: FakeWallet) => ({
    id: w.id,
    accountId: w.accountId,
    currency: w.currency,
  })

  return {
    addInvoice,
    authorizeSpend: async ({ walletId }) => walletId as SpendableWalletId,
    payInvoice,
    invoiceFromHash,
    getBalance,
    resolveSelection,
    listWallets: async (accountId) =>
      [...wallets.values()].filter((w) => w.accountId === accountId).map(view),
    findWallet: async (walletId) => {
      const wallet = wallets.get(walletId)
      return wallet === undefined ? httpError(404, "Wallet not found") : view(wallet)
    },
    bankOwnerWalletId: async () => bankOwner,
    sleep: async () => undefined,
    addWallet: ({ id, accountId, currency, cents }) => {
      wallets.set(id, {
        id: id as WalletId,
        accountId: accountId as AccountId,
        currency,
        micros: cents * MICROS_PER_CENT,
      })
    },
    setMicros: (walletId, micros) => {
      const wallet = wallets.get(walletId)
      if (wallet !== undefined) wallet.micros = micros
    },
    cents: (walletId) => (wallets.get(walletId)?.micros ?? 0) / MICROS_PER_CENT,
    setRoute: (next) => {
      route = next
    },
    setBankOwner: (walletId) => {
      bankOwner = walletId as WalletId
    },
    nextPay: (kind) => {
      pays.push(kind)
    },
    nextMint: (kind) => {
      mintFailure = kind
    },
    nextCheck: (kind) => {
      checkFailure = kind
    },
    purge: (hash) => {
      const invoice = invoices.get(hash)
      if (invoice !== undefined) invoice.purged = true
    },
    setNow: (date) => {
      nowMs = date.getTime()
    },
    invoices: () => [...invoices.values()],
    counts,
  }
}
