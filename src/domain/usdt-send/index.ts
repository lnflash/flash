import { USDTAmount } from "@domain/shared/MoneyAmount"

/**
 * Pure rules for outbound USDT (ERC-20 on Ethereum): amounts in micro-USDT,
 * destination addresses, and the IBEX crypto-send status mapping.
 * No IO here.
 */

export const USDT_DECIMALS = 6
const MICRO = 1_000_000n

// "12", "12.5", "12.500001". No sign, exponent, separators or more than 6 dp.
const DECIMAL = /^(0|[1-9]\d{0,11})(?:\.(\d{1,6}))?$/

export function parseUsdtMicro(input: unknown): bigint | undefined {
  if (typeof input !== "string") return undefined
  const m = DECIMAL.exec(input.trim())
  if (!m) return undefined
  return BigInt(m[1]) * MICRO + BigInt((m[2] ?? "").padEnd(USDT_DECIMALS, "0"))
}

/** At least 2 decimals, at most 6, no trailing zeros beyond the 2nd. */
export function formatUsdtMicro(micro: bigint): string {
  if (micro < 0n) throw new Error("negative USDT amount")
  const whole = micro / MICRO
  const frac = (micro % MICRO).toString().padStart(USDT_DECIMALS, "0")
  const trimmed = frac.replace(/0+$/, "").padEnd(2, "0")
  return `${whole}.${trimmed}`
}

// ---------------------------------------------------------------------------
// Ethereum address: 0x + 40 hex. Mixed case must carry a valid EIP-55
// checksum; all-lower / all-upper hex carries no checksum and is accepted.
// The zero address is refused (tokens sent there are burned).

const KECCAK_RC = [
  0x0000000000000001n,
  0x0000000000008082n,
  0x800000000000808an,
  0x8000000080008000n,
  0x000000000000808bn,
  0x0000000080000001n,
  0x8000000080008081n,
  0x8000000000008009n,
  0x000000000000008an,
  0x0000000000000088n,
  0x0000000080008009n,
  0x000000008000000an,
  0x000000008000808bn,
  0x800000000000008bn,
  0x8000000000008089n,
  0x8000000000008003n,
  0x8000000000008002n,
  0x8000000000000080n,
  0x000000000000800an,
  0x800000008000000an,
  0x8000000080008081n,
  0x8000000000008080n,
  0x0000000080000001n,
  0x8000000080008008n,
]
const KECCAK_ROT = [
  0, 1, 62, 28, 27, 36, 44, 6, 55, 20, 3, 10, 43, 25, 39, 41, 45, 15, 21, 8, 18, 2, 61,
  56, 14,
]
const MASK64 = (1n << 64n) - 1n
const rotl = (x: bigint, n: number) =>
  n === 0 ? x : ((x << BigInt(n)) | (x >> BigInt(64 - n))) & MASK64

function keccakF(s: bigint[]) {
  for (let round = 0; round < 24; round++) {
    const c = [0, 1, 2, 3, 4].map(
      (x) => s[x] ^ s[x + 5] ^ s[x + 10] ^ s[x + 15] ^ s[x + 20],
    )
    for (let x = 0; x < 5; x++) {
      const d = c[(x + 4) % 5] ^ rotl(c[(x + 1) % 5], 1)
      for (let y = 0; y < 25; y += 5) s[y + x] ^= d
    }
    const b: bigint[] = new Array(25)
    for (let x = 0; x < 5; x++)
      for (let y = 0; y < 5; y++)
        b[y + 5 * ((2 * x + 3 * y) % 5)] = rotl(s[x + 5 * y], KECCAK_ROT[x + 5 * y])
    for (let x = 0; x < 5; x++)
      for (let y = 0; y < 25; y += 5)
        s[y + x] = b[y + x] ^ (~b[y + ((x + 1) % 5)] & MASK64 & b[y + ((x + 2) % 5)])
    s[0] ^= KECCAK_RC[round]
  }
}

/** Keccak-256 (Ethereum's, not NIST SHA3-256). Hex out. */
export function keccak256Hex(data: Uint8Array): string {
  const rate = 136
  const padded = new Uint8Array(Math.ceil((data.length + 1) / rate) * rate)
  padded.set(data)
  padded[data.length] ^= 0x01
  padded[padded.length - 1] ^= 0x80
  const s: bigint[] = new Array(25).fill(0n)
  for (let off = 0; off < padded.length; off += rate) {
    for (let i = 0; i < rate / 8; i++) {
      let lane = 0n
      for (let j = 7; j >= 0; j--) lane = (lane << 8n) | BigInt(padded[off + i * 8 + j])
      s[i] ^= lane
    }
    keccakF(s)
  }
  let out = ""
  for (let i = 0; i < 4; i++)
    for (let j = 0; j < 8; j++)
      out += Number((s[i] >> BigInt(8 * j)) & 0xffn)
        .toString(16)
        .padStart(2, "0")
  return out
}

export function toChecksumAddress(lowerHex40: string): string {
  const hash = keccak256Hex(new TextEncoder().encode(lowerHex40))
  let out = "0x"
  for (let i = 0; i < 40; i++)
    out += parseInt(hash[i], 16) >= 8 ? lowerHex40[i].toUpperCase() : lowerHex40[i]
  return out
}

/** Lower-case `0x…` address, or undefined when invalid. */
export function parseEthereumAddress(input: unknown): string | undefined {
  if (typeof input !== "string") return undefined
  const raw = input.trim()
  if (!/^0x[0-9a-fA-F]{40}$/.test(raw)) return undefined
  const body = raw.slice(2)
  const lower = body.toLowerCase()
  if (/^0{40}$/.test(lower)) return undefined
  const mixed = body !== lower && body !== body.toUpperCase()
  if (mixed && toChecksumAddress(lower) !== raw) return undefined
  return `0x${lower}`
}

// ---------------------------------------------------------------------------
// IBEX crypto-send transaction → provider status.
//
// Evidence (read 2026-11-30):
//   https://docs.poweredbyibex.io/transactions.md — type 10 "Crypto Send";
//     status lifecycle prepared → pending → completed → refunded, ↘ failed;
//     "Only completed, failed, and refunded are terminal"; refunded "only
//     reachable for Withdrawals (fiat off-ramp)".
//   https://docs.poweredbyibex.io/crypto-send.md — send lifecycle
//     "pending → completed or failed"; webhook adds crypto.networkTransactionId
//     and sendInfo.id.
// Anything else is refused, never guessed at.

export const IBEX_CRYPTO_SEND_TYPE_ID = 10

export type ProviderSendStatus = "pending" | "completed" | "failed"

export type IbexSendReading =
  | { ok: true; status: ProviderSendStatus; transactionId: string }
  | { ok: false; reason: string }

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v)

export function readIbexCryptoSend(
  tx: unknown,
  expect: { transactionId: string; accountId: string; amountMicro: bigint },
): IbexSendReading {
  if (!isRecord(tx)) return { ok: false, reason: "shape" }
  if (!expect.transactionId || tx.id !== expect.transactionId)
    return { ok: false, reason: "id" }
  if (tx.transactionTypeId !== IBEX_CRYPTO_SEND_TYPE_ID)
    return { ok: false, reason: "type" }
  if (tx.accountId !== expect.accountId) return { ok: false, reason: "account" }
  if (tx.currencyId !== USDTAmount.currencyId) return { ok: false, reason: "currency" }
  // Refuse excess fractional precision rather than rounding a different amount to the approved one.
  const amount =
    typeof tx.amount === "number" ? parseUsdtMicro(String(tx.amount)) : undefined
  // IBEX's amount is the account-currency amount moved. Whether it includes
  // the network fee is not documented, so a mismatch is reported, not mapped.
  if (amount === undefined || amount !== expect.amountMicro)
    return { ok: false, reason: "amount" }
  const raw = typeof tx.status === "string" ? tx.status.toLowerCase() : ""
  const status: ProviderSendStatus | undefined =
    raw === "prepared" || raw === "pending"
      ? "pending"
      : raw === "completed"
        ? "completed"
        : raw === "failed"
          ? "failed"
          : undefined
  if (!status) return { ok: false, reason: `status:${raw || "missing"}` }
  return { ok: true, status, transactionId: expect.transactionId }
}
