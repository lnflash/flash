import {
  PRODUCTION_PILOT_AMOUNT_MICRO,
  readCryptoReceiveCredit,
} from "@domain/usdt-send/live"

import {
  LivePilotPolicy,
  PilotEvidence,
  productionMovesMoney,
  storedApprovalMatches,
} from "./live-send"
import { Send } from "./send"

/**
 * Production admission: whether a pilot or general deployment may admit a new
 * funded quote or submit (live-send.ts context). Read from durable records
 * and the provider each time; no operator flag, no id in code.
 *
 *   both     the configured clearing account is not a Flash customer wallet
 *   general  the completed production pilot is proven:
 *              - the configured send row (explicit account and send id):
 *                live, production, pilot stage, COMPLETED, 1.00 net, through
 *                this very clearing account, approval digest recomputed from
 *                its own stored terms;
 *              - its persisted chain proof: txHash, and chain_verified
 *                evidence naming exactly that hash;
 *              - an independent posted receive credit: the configured receive
 *                transaction is a completed USDT crypto receive of exactly
 *                the row's amount back to the pilot sender's own USDT wallet, whose chain
 *                hash is the row's txHash.
 * Anything absent, unreadable or different is false. Errors propagate; the
 * caller treats them as false.
 */

export type AdmissionDeps = {
  getSend(accountId: string, id: string): Promise<Send | null>
  transactionDetails(id: string): Promise<unknown | null>
  /** The chain hash IBEX records for a transaction; undefined when none. */
  transactionNetworkId(id: string): Promise<string | undefined>
  /** Whether this id is a Flash customer wallet. */
  isCustomerWallet(id: string): Promise<boolean>
}

const TX_HASH = /^0x[0-9a-f]{64}$/

export async function productionAdmitted(
  p: LivePilotPolicy,
  d: AdmissionDeps,
): Promise<boolean> {
  const prod = p.production
  const clearing = p.clearingAccountId
  if (!prod || !clearing || !productionMovesMoney(p)) return false
  if (await d.isCustomerWallet(clearing)) return false
  if (prod.stage === "pilot") return true
  if (prod.stage !== "general") return false
  return pilotProven(prod.pilotEvidence, clearing, d)
}

export async function pilotProven(
  e: PilotEvidence | undefined,
  clearingAccountId: string,
  d: Pick<AdmissionDeps, "getSend" | "transactionDetails" | "transactionNetworkId">,
): Promise<boolean> {
  if (!e) return false
  const s = await d.getSend(e.accountId, e.sendId)
  const l = s?.live
  if (!s || !l || s.simulated || s.id !== e.sendId || s.accountId !== e.accountId)
    return false
  if (s.status !== "COMPLETED") return false
  if (l.environment !== "production" || l.production?.stage !== "pilot") return false
  if (l.clearingAccountId !== clearingAccountId) return false
  if (!storedApprovalMatches(s)) return false
  if (BigInt(s.amountMicro) !== PRODUCTION_PILOT_AMOUNT_MICRO) return false
  const txHash = s.txHash?.toLowerCase()
  if (!txHash || !TX_HASH.test(txHash)) return false
  if (
    !l.evidence?.some(
      (x) => x.kind === "chain_verified" && x.ref?.toLowerCase() === txHash,
    )
  )
    return false
  if (e.receiveWalletId === clearingAccountId || e.receiveWalletId !== s.walletId)
    return false
  const credit = readCryptoReceiveCredit(
    await d.transactionDetails(e.receiveTransactionId),
    {
      transactionId: e.receiveTransactionId,
      accountId: e.receiveWalletId,
      amountMicro: BigInt(s.amountMicro),
    },
  )
  if (!credit.ok) return false
  const network = await d.transactionNetworkId(e.receiveTransactionId)
  return network?.toLowerCase() === txHash
}
