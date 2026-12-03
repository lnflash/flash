import type {
  Capability,
  ReadOutcome,
  Send,
  SubmitOutcome,
  UsdtSendProvider,
} from "@app/usdt-send/send"
import { keccak256Hex } from "@domain/usdt-send"

/**
 * PRIVATE TEST FIXTURE. Moves no funds and calls no provider.
 *
 * Mirrors IBEX's documented crypto-send lifecycle (pending → completed |
 * failed, network hash possibly absent) so the app's state machine, retries
 * and Activity can be exercised end to end. Every quote and send it touches is
 * stored with simulated: true and is invisible to live mode.
 *
 * The outcome is chosen by the cents of the amount (so a tester can pick it
 * from the normal Send screen):
 *
 *   x.12  fee quote unavailable            → FEE_QUOTE_UNAVAILABLE, nothing stored
 *   x.13  provider refuses the submit      → FAILED (PROVIDER_REJECTED)
 *   x.42  submit answer lost (timeout)     → UNCERTAIN, then found: COMPLETED after 20 s
 *   x.66  accepted, then fails on network  → PENDING, FAILED after 10 s
 *   x.77  completes without a network hash → PENDING, COMPLETED (txHash null) after 10 s
 *   x.99  submit answer lost, never found  → UNCERTAIN (stays; ops case)
 *   other accepted                         → PENDING, hash at 5 s, COMPLETED at 15 s
 *
 * Simulated balance: SIM_BALANCE minus the totals of this account's
 * simulated sends that are not FAILED.
 */
export const SIM_FEE_MICRO = 1_250_000n // 1.25 USDT
export const SIM_BALANCE_MICRO = 500_000_000n // 500.00 USDT
export const SIM_MIN_MICRO = 1_000_000n // IBEX guide: USDT minimum send 1
export const SIM_MAX_MICRO = 1_000_000_000n // 1000.00 USDT

const cents = (micro: bigint) => Number((micro % 1_000_000n) / 10_000n)

export type SimulatedProviderDeps = {
  /** Sum of totalMicro over this account's simulated sends that are not FAILED. */
  debitedMicro(accountId: string): Promise<bigint>
  now?: () => Date
}

export function simulatedTxHash(sendId: string) {
  return `0x${keccak256Hex(new TextEncoder().encode(`flash-usdt-send-simulation:${sendId}`))}`
}

export function simulatedUsdtSendProvider(d: SimulatedProviderDeps): UsdtSendProvider {
  const now = d.now ?? (() => new Date())
  const age = (s: Send) => now().getTime() - s.createdAt.getTime()
  const txId = (s: Send) => `sim_${s.id}`

  return {
    simulated: true,

    async capability(): Promise<Capability> {
      return { available: true, minMicro: SIM_MIN_MICRO, maxMicro: SIM_MAX_MICRO }
    },

    async quoteFee({ amountMicro }) {
      return cents(amountMicro) === 12 ? undefined : SIM_FEE_MICRO
    },

    async balanceMicro({ accountId }) {
      const left = SIM_BALANCE_MICRO - (await d.debitedMicro(accountId))
      return left > 0n ? left : 0n
    },

    async submit(send): Promise<SubmitOutcome> {
      switch (cents(BigInt(send.amountMicro))) {
        case 13:
          return { kind: "rejected", reason: "simulated_rejection" }
        case 42:
        case 99:
          return { kind: "unknown", detail: "simulated_timeout" }
        default:
          return { kind: "accepted", transactionId: txId(send), status: "pending" }
      }
    },

    async read(send): Promise<ReadOutcome> {
      const t = age(send)
      const found = (status: "pending" | "completed" | "failed", hash: boolean) =>
        ({
          kind: "found",
          transactionId: txId(send),
          status,
          ...(hash ? { txHash: simulatedTxHash(send.id) } : {}),
        }) as const
      switch (cents(BigInt(send.amountMicro))) {
        case 13:
          return { kind: "not_found" }
        case 42:
          return t < 20_000 ? { kind: "not_found" } : found("completed", true)
        case 99:
          return { kind: "not_found" }
        case 66:
          return t < 10_000 ? found("pending", false) : found("failed", false)
        case 77:
          return t < 10_000 ? found("pending", false) : found("completed", false)
        default:
          return t < 5_000
            ? found("pending", false)
            : t < 15_000
              ? found("pending", true)
              : found("completed", true)
      }
    },
  }
}
