import type {
  Capability,
  ReadOutcome,
  Send,
  SubmitOutcome,
  UsdtSendProvider,
} from "@app/usdt-send/send"
import { readIbexCryptoSend } from "@domain/usdt-send"

/**
 * Live IBEX adapter for outbound USDT. FAIL-CLOSED.
 *
 * IBEX documents POST /accounts/{id}/crypto/send {cryptoSendInfosId, amount}
 * (https://docs.poweredbyibex.io/api/cryptosend). It does not document three
 * things a user-facing send needs (see docs/usdt-send.md, "Provider gap"):
 *
 *   1. a binding fee: GET /crypto/send/infos/{id}/fee is an "estimated network
 *      fee" whose documented 200 body is CryptoSendInfo, with no fee field,
 *      and whether the fee is added to or taken from `amount` is unstated;
 *   2. idempotency: the send body has no idempotency key or client reference
 *      and duplicate behaviour is undocumented;
 *   3. a test path: no Ethereum testnet for crypto send is documented for the
 *      sandbox.
 *
 * Until IBEX confirms these in writing (and a sandbox send proves them), this
 * adapter reports PROVIDER_CONTRACT_UNVERIFIED, quotes nothing and never calls
 * the send endpoint. Only the read-back is implemented, so a send made by a
 * future confirmed adapter is reconciled by the documented status lifecycle.
 */
export type IbexReadDeps = {
  /** GET a transaction by id; resolves undefined when IBEX answers 404. */
  getTransaction(id: string): Promise<unknown | undefined>
  report?: (event: string, data: Record<string, unknown>) => void
}

export function ibexUsdtSendProvider(d: IbexReadDeps): UsdtSendProvider {
  const report = d.report ?? (() => undefined)
  return {
    simulated: false,

    async capability(): Promise<Capability> {
      return { available: false, reason: "PROVIDER_CONTRACT_UNVERIFIED" }
    },

    async quoteFee() {
      return undefined
    },

    async balanceMicro() {
      return 0n
    },

    async submit(): Promise<SubmitOutcome> {
      // Unreachable through the service (capability is unavailable). Refused
      // before any provider call, so FAILED here is true: nothing was sent.
      return { kind: "rejected", reason: "provider_contract_unverified" }
    },

    async read(send: Send): Promise<ReadOutcome> {
      // Without a provider transaction id there is no documented lookup by
      // Flash reference; an UNCERTAIN send stays UNCERTAIN for ops.
      if (!send.providerTransactionId) return { kind: "not_found" }
      let tx: unknown
      try {
        tx = await d.getTransaction(send.providerTransactionId)
      } catch {
        return { kind: "unavailable" }
      }
      if (tx === undefined) return { kind: "not_found" }
      const reading = readIbexCryptoSend(tx, {
        transactionId: send.providerTransactionId,
        accountId: send.walletId,
        amountMicro: BigInt(send.amountMicro),
      })
      if (!reading.ok) {
        report("ibex_readback_refused", { sendId: send.id, reason: reading.reason })
        return { kind: "unavailable" }
      }
      return {
        kind: "found",
        transactionId: reading.transactionId,
        status: reading.status,
      }
    },
  }
}
