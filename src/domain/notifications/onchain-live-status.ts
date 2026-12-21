import { createHash } from "crypto"

// The silent push that moves the app's lock screen live status for an
// on-chain receive (flash-mobile app/live-status/server-flights.ts reads it).
// One push per IBEX status; the app never moves a status backwards, so a
// repeated or late delivery changes nothing.

export const ONCHAIN_LIVE_STATUS_TYPE = "onchain_receive_status"

/**
 * A one-way key for the receive: the lock screen and the push carry no IBEX
 * id. 64 lowercase hex, the shape the app's live status keys take.
 */
export const onChainLiveStatusKey = (id: string): string =>
  createHash("sha256")
    .update("flash.onchain.receive.v1\n" + id)
    .digest("hex")

/** The app's stages: 1 seen, 2 in a block, 3 done. Outcome 0 live, 1 success, 2 failure. */
export const onChainLiveStage = (
  status: string,
): { stage: 1 | 2 | 3; outcome: 0 | 1 | 2 } | undefined => {
  switch (status.toUpperCase()) {
    case "INITIATED":
    case "MEMPOOL":
      return { stage: 1, outcome: 0 }
    case "BLOCKCHAIN":
      return { stage: 2, outcome: 0 }
    case "CONFIRMED":
      return { stage: 3, outcome: 1 }
    case "FAILED":
      return { stage: 1, outcome: 2 }
    default:
      return undefined
  }
}

export type OnChainLiveStatusInput = {
  /** The one id every delivery for a receive carries; the key is made from it alone. */
  ibexTransactionId: string
  status: string
  walletId: string
  currency: string
  /** In the wallet's currency, major units (dollars for USD and USDT). */
  amount?: number
  amountSat?: number
  /** The receiving address: the person's own, so the app can match a status it already shows. */
  address?: string
}

/** The data payload, or undefined when the receive cannot be named or the status is unknown. */
export const onChainLiveStatusData = (
  input: OnChainLiveStatusInput,
): { [key: string]: string } | undefined => {
  const id = input.ibexTransactionId
  const stage = onChainLiveStage(input.status)
  if (!id || !stage) return undefined
  const data: { [key: string]: string } = {
    type: ONCHAIN_LIVE_STATUS_TYPE,
    key: onChainLiveStatusKey(id),
    status: input.status.toUpperCase(),
    stage: String(stage.stage),
    outcome: String(stage.outcome),
    walletId: input.walletId,
    currency: input.currency,
  }
  if (input.amount !== undefined && Number.isFinite(input.amount))
    data.amount = String(input.amount)
  if (input.amountSat !== undefined && Number.isFinite(input.amountSat))
    data.amountSat = String(Math.round(input.amountSat))
  if (input.address) data.address = input.address
  return data
}
