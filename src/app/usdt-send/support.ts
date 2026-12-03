import { formatUsdtMicro, readIbexCryptoSend } from "@domain/usdt-send"
import {
  mergeRecipientFacts,
  openTransferLock,
  proveRecipient,
  readDispatchFee,
  readInternalCredit,
  readInternalDebit,
  readRecipientFacts,
  IBEX_SEND_FEE_CONTRACT,
  sha256Hex,
  type RecipientFacts,
} from "@domain/usdt-send/live"

import type { ChainVerifier } from "./chain-proof"
import { storedApprovalMatches } from "./live-send"
import type { HubSignalInput, LiveIbexPort } from "./live-send"
import type { LiveEvidenceEntry, Send } from "./send"

export type ArchivedDelivery = {
  body: string
  webhookId: string
  timestamp: string
  signature: string
}
export interface SupportStore {
  list(before?: string, receiptId?: string): Promise<Send[]>
  get(id: string): Promise<Send | null>
  complete(
    snapshot: Send,
    set: Record<string, unknown>,
    audit: LiveEvidenceEntry[],
  ): Promise<boolean>
}
export type SupportDeps = {
  store: SupportStore
  provider: Pick<LiveIbexPort, "transactionDetails" | "getCryptoSendTransaction">
  chain: ChainVerifier
  authenticateArchive: (
    a: ArchivedDelivery,
    dispatched: Date,
  ) => HubSignalInput | undefined
  now?: () => Date
}
const receiptPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const statusOf = (s: Send) =>
  s.status === "COMPLETED" ? "Sent" : s.status === "UNCERTAIN" ? "Checking" : s.status
const view = (s: Send) => ({
  receiptId: s.id,
  status: statusOf(s),
  amount: formatUsdtMicro(BigInt(s.amountMicro)),
  fee: formatUsdtMicro(BigInt(s.feeMicro)),
  total: formatUsdtMicro(BigInt(s.totalMicro)),
  openedAt: s.createdAt.toISOString(),
})
// Support can supply signed bytes but never a trusted ID, address or transaction hash.
export function usdtSupport(deps: SupportDeps) {
  async function list(before?: string, receiptId?: string) {
    if ([before, receiptId].some((v) => v != null && !receiptPattern.test(v)))
      throw Error("Invalid receipt number.")
    return (await deps.store.list(before, receiptId)).map(view)
  }
  async function resolve(id: string, actor: string, archive?: ArchivedDelivery) {
    if (!actor?.trim() || !receiptPattern.test(id))
      throw Error("Invalid support request.")
    const send = await deps.store.get(id)
    if (!send?.live || send.simulated) throw Error("Receipt not found.")
    const result = (message: string, updated = send) => ({ ...view(updated), message })
    if (send.status === "COMPLETED") return result("Already sent.")
    const live = send.live
    if (
      send.status !== "UNCERTAIN" ||
      live.uncertainLeg !== "dispatch" ||
      !live.dispatchStartedAt ||
      live.refund ||
      live.dispatchFailedSeenAt ||
      send.failureReason ||
      (live.followUp &&
        !live.followUp.startsWith("dispatch_unresolved:") &&
        !live.followUp.startsWith("completion_unproven:"))
    )
      return result("This receipt needs a separate investigation.")
    const clearing = live.clearingAccountId
    const collect = live.collect
    if (
      !clearing ||
      !collect?.debitTransactionId ||
      !collect.creditTransactionId ||
      !collect.payStartedAt ||
      live.openLock !== openTransferLock(send) ||
      // TEST: the owner's digest; production: recomputed from its own terms.
      !storedApprovalMatches(send) ||
      BigInt(send.amountMicro) + BigInt(send.feeMicro) !== BigInt(send.totalMicro)
    )
      return result("The approved payment and its funding could not be matched.")
    const history = live.evidence ?? []
    const events = history.filter((e) => e.kind === "webhook")
    const signals: HubSignalInput[] = events.map((e) => ({
      transactionId: e.detail ?? "",
      sendInfoId: live.sendInfoId,
      webhookId: e.ref,
      facts: e.recipient,
    }))
    if (archive) {
      const signed = deps.authenticateArchive(archive, live.dispatchStartedAt)
      if (!signed || signed.sendInfoId !== live.sendInfoId)
        return result("This signed delivery could not be verified for this receipt.")
      signals.push(signed)
    }
    if (!signals.length) return result("Awaiting a signed IBEX delivery for this payout.")
    const txId = signals[0].transactionId
    if (
      !txId ||
      signals.some(
        (s) => s.transactionId !== txId || !s.webhookId || s.webhookId === "unidentified",
      ) ||
      history.some(
        (e) =>
          (e.kind === "dispatch_accepted" || e.kind === "dispatch_adopted") &&
          e.ref !== txId,
      ) ||
      (send.providerTransactionId && send.providerTransactionId !== txId)
    )
      return result("The provider references conflict. Escalate this receipt.")
    let facts: RecipientFacts = live.recipient ?? {}
    for (const signal of signals) {
      const merged = mergeRecipientFacts(facts, signal.facts ?? {})
      if (!merged.ok) return result("The recipient evidence conflicts.")
      facts = merged
    }
    const readings = await Promise.all([
      deps.provider.transactionDetails(collect.debitTransactionId),
      deps.provider.transactionDetails(collect.creditTransactionId),
      deps.provider.getCryptoSendTransaction(txId),
    ]).catch(() => undefined)
    if (!readings) return result("IBEX is unavailable. Check again later.")
    const [debit, credit, payout] = readings
    const total = BigInt(send.totalMicro),
      amount = BigInt(send.amountMicro)
    const d = readInternalDebit(debit, { accountId: send.walletId, amountMicro: total })
    const debitRow = debit as {
      transactionTypeId?: number
      payment?: { hash?: string }
      status?: string
    } | null
    const c = readInternalCredit(credit, {
      accountId: clearing,
      amountMicro: total,
      transactionId: collect.creditTransactionId,
      hash: collect.hash,
    })
    if (
      !d.ok ||
      d.transactionId !== collect.debitTransactionId ||
      debitRow?.transactionTypeId !== 2 ||
      debitRow.status !== "completed" ||
      typeof debitRow.payment?.hash !== "string" ||
      debitRow.payment.hash.toLowerCase() !== collect.hash ||
      !c.ok
    )
      return result("IBEX could not confirm both sides of the original debit.")
    const p = readIbexCryptoSend(payout, {
      accountId: clearing,
      amountMicro: amount,
      transactionId: txId,
    })
    if (!p.ok || p.status !== "completed")
      return result("IBEX has not verified this payout as complete.")
    const own = readRecipientFacts(payout)
    const combined = own.ok && mergeRecipientFacts(facts, own)
    const proof =
      combined &&
      combined.ok &&
      proveRecipient(combined, { sendInfoId: live.sendInfoId, address: send.address })
    if (
      !proof ||
      !proof.ok ||
      (send.txHash && send.txHash.toLowerCase() !== proof.txHash)
    )
      return result(
        "The signed evidence does not identify the approved recipient and transfer.",
      )
    const chain = await deps.chain({
      txHash: proof.txHash,
      address: send.address,
      amountMicro: amount,
    })
    if (!chain.ok)
      return result(
        chain.reason === "unavailable"
          ? "Ethereum verification is unavailable. Check again later."
          : "Ethereum has not verified the exact final credit.",
      )
    const at = (deps.now ?? (() => new Date()))()
    const fee = readDispatchFee(payout, IBEX_SEND_FEE_CONTRACT)
    const set: Record<string, unknown> = {
      "status": "COMPLETED",
      "providerTransactionId": txId,
      "txHash": proof.txHash,
      "checkedAt": at,
      "updatedAt": at,
      "live.followUp": null,
      "live.uncertainLeg": null,
      "live.openLock": null,
      "live.providerFee": fee.raw,
      "live.recipient": {
        sendInfoId: live.sendInfoId,
        networkTransactionId: proof.txHash,
        address: send.address,
      },
    }
    if (fee.actualFeeMicro !== undefined) {
      set["live.actualFeeMicro"] = fee.actualFeeMicro.toString()
      set["live.feeVarianceMicro"] = (
        BigInt(send.feeMicro) - fee.actualFeeMicro
      ).toString()
    }
    const audit: LiveEvidenceEntry[] = [
      {
        at,
        kind: "dispatch_readback",
        ref: txId,
        sha256: sha256Hex(JSON.stringify(payout)),
        detail: "completed",
      },
      {
        at,
        kind: "chain_verified",
        ref: proof.txHash,
        detail: `block ${chain.blockNumber} ${chain.blockHash}; finalized ${chain.finalized}`,
      },
      {
        at,
        kind: "support_resolved",
        ref: actor,
        detail: Array.from(new Set(signals.map((s) => s.webhookId))).join(","),
      },
    ]
    if (archive)
      audit.push({
        at,
        kind: "support_signed_delivery",
        ref: archive.webhookId,
        sha256: sha256Hex(archive.body),
      })
    const committed = await deps.store.complete(send, set, audit)
    const current = await deps.store.get(id)
    if (!current) throw Error("Receipt unavailable.")
    return result(
      committed
        ? "Original receipt resolved."
        : current.status === "COMPLETED"
          ? "Already sent."
          : "Receipt changed. Review it again.",
      current,
    )
  }
  return { list, resolve }
}
