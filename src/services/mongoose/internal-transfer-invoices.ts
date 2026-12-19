import type { InternalTransferOrigin } from "@domain/payment-splits"

import { parseRepositoryError } from "./utils"
import { InternalTransferInvoice } from "./schema"

const isDuplicateKeyError = (error: unknown): boolean =>
  (error as { code?: number } | null)?.code === 11000

// Typed RepositoryErrors, so every failure maps cleanly through error-map.
const toError = (error: unknown): RepositoryError => parseRepositoryError(error)

type InternalTransferInvoiceFields = {
  paymentHash: string
  senderWalletId?: string
  recipientWalletId?: string
  origin: InternalTransferOrigin
}

/**
 * Writes this sender's marker for the hash and says whether this call created
 * it (`created: false` when the same hash, sender and origin was already
 * marked). Markers are one row per (hash, sender, origin): another wallet
 * paying the same hash gets its own row. A caller that may later withdraw its
 * marker (deleteInternalTransferInvoice) must only do so when it created it.
 */
export const insertInternalTransferInvoice = async ({
  paymentHash,
  senderWalletId,
  recipientWalletId,
  origin,
}: InternalTransferInvoiceFields): Promise<{ created: boolean } | RepositoryError> => {
  try {
    await InternalTransferInvoice.create({
      paymentHash: paymentHash.toLowerCase(),
      senderWalletId,
      recipientWalletId,
      origin,
      createdAt: new Date(),
    })
    return { created: true }
  } catch (error) {
    if (isDuplicateKeyError(error)) return { created: false }
    return toError(error)
  }
}

/**
 * Marks a payment hash as an invoice Flash minted for one of its own transfers
 * (ENG-653), so a receive on it never triggers the recipient's payment splits.
 * Recording the same hash, sender and origin twice is a no-op.
 */
export const recordInternalTransferInvoice = async (
  fields: InternalTransferInvoiceFields,
): Promise<true | RepositoryError> => {
  const inserted = await insertInternalTransferInvoice(fields)
  return inserted instanceof Error ? inserted : true
}

/**
 * Withdraws a marker this process wrote for a payment that was then rejected
 * outright. Matches on origin and sender as well as the hash, so it only ever
 * removes the caller's own row: another wallet's marker for the same hash
 * stays, and the hash stays internal. Returns whether a row was removed.
 */
export const deleteInternalTransferInvoice = async ({
  paymentHash,
  senderWalletId,
  origin,
}: {
  paymentHash: string
  senderWalletId: string
  origin: InternalTransferOrigin
}): Promise<boolean | RepositoryError> => {
  try {
    const result = await InternalTransferInvoice.deleteOne({
      paymentHash: { $eq: paymentHash.toLowerCase() },
      senderWalletId: { $eq: senderWalletId },
      origin: { $eq: origin },
    })
    return result.deletedCount > 0
  } catch (error) {
    return toError(error)
  }
}

type LnSendKey = { paymentHash: string; senderWalletId: string }

const lnSendFilter = ({ paymentHash, senderWalletId }: LnSendKey) => ({
  paymentHash: { $eq: paymentHash.toLowerCase() },
  senderWalletId: { $eq: senderWalletId },
  origin: { $eq: "ln-send" satisfies InternalTransferOrigin },
})

export type LnSendFinalStatus = "success" | "failed"

/**
 * Notes, on this sender's ln-send marker, the IBEX transaction of its latest
 * attempt on the hash, and forgets the outcome stored for an earlier attempt.
 * Returns whether a marker was there to update.
 */
export const recordLnSendTransaction = async ({
  paymentHash,
  senderWalletId,
  ibexTransactionId,
}: LnSendKey & { ibexTransactionId: string }): Promise<boolean | RepositoryError> => {
  try {
    const result = await InternalTransferInvoice.updateOne(
      lnSendFilter({ paymentHash, senderWalletId }),
      { $set: { ibexTransactionId }, $unset: { sendStatus: "" } },
    )
    return result.matchedCount > 0
  } catch (error) {
    return toError(error)
  }
}

/**
 * This sender's own ln-send marker for the hash, or null. Unlike
 * isInternalTransferInvoice it answers for one wallet only: it is how a read
 * of a payment's outcome is tied to the wallet that sent it.
 */
export const findLnSend = async (
  key: LnSendKey,
): Promise<
  { ibexTransactionId?: string; sendStatus?: LnSendFinalStatus } | null | RepositoryError
> => {
  try {
    const row = await InternalTransferInvoice.findOne(lnSendFilter(key), {
      _id: 0,
      ibexTransactionId: 1,
      sendStatus: 1,
    }).lean()
    if (!row) return null
    return {
      ibexTransactionId: row.ibexTransactionId ?? undefined,
      sendStatus: (row.sendStatus as LnSendFinalStatus | null | undefined) ?? undefined,
    }
  } catch (error) {
    return toError(error)
  }
}

/**
 * Stores the final outcome of the attempt `ibexTransactionId` names, so later
 * reads need not ask IBEX again. A newer attempt (another transaction id) is
 * left alone.
 */
export const storeLnSendFinalStatus = async ({
  paymentHash,
  senderWalletId,
  ibexTransactionId,
  sendStatus,
}: LnSendKey & {
  ibexTransactionId: string
  sendStatus: LnSendFinalStatus
}): Promise<true | RepositoryError> => {
  try {
    await InternalTransferInvoice.updateOne(
      {
        ...lnSendFilter({ paymentHash, senderWalletId }),
        ibexTransactionId: { $eq: ibexTransactionId },
      },
      { $set: { sendStatus } },
    )
    return true
  } catch (error) {
    return toError(error)
  }
}

export type InternalTransferInvoiceRecord = {
  paymentHash: string
  senderWalletId?: string
  recipientWalletId?: string
  origin: InternalTransferOrigin
}

// Markers are one row per (hash, sender, origin); a hash legitimately has a
// handful at most. The cap only bounds a pathological read.
const MAX_MARKERS_PER_HASH = 10

/**
 * Every live marker for the hash (any sender, any origin), for readers that
 * must see who else claimed it. Returns [] once the TTL has expired them.
 */
export const listInternalTransferInvoices = async (
  paymentHash: string,
): Promise<InternalTransferInvoiceRecord[] | RepositoryError> => {
  try {
    const rows = await InternalTransferInvoice.find(
      { paymentHash: { $eq: paymentHash.toLowerCase() } },
      { _id: 0, paymentHash: 1, senderWalletId: 1, recipientWalletId: 1, origin: 1 },
    )
      .limit(MAX_MARKERS_PER_HASH)
      .lean()
    return rows.map((row) => ({
      paymentHash: row.paymentHash,
      senderWalletId: row.senderWalletId ?? undefined,
      recipientWalletId: row.recipientWalletId ?? undefined,
      origin: row.origin as InternalTransferOrigin,
    }))
  } catch (error) {
    return toError(error)
  }
}

/**
 * True while ANY marker exists for the hash, whoever wrote it and whatever its
 * origin: one Flash payer is enough to make the receive Flash-to-Flash.
 */
export const isInternalTransferInvoice = async (
  paymentHash: string,
): Promise<boolean | RepositoryError> => {
  try {
    const found = await InternalTransferInvoice.exists({
      paymentHash: { $eq: paymentHash.toLowerCase() },
    })
    return found !== null
  } catch (error) {
    return toError(error)
  }
}
