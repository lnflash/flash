import { parseRepositoryError } from "./utils"
import { VerifiedFlashTransfer } from "./schema"

export type VerifiedFlashTransferSource = "send" | "history-pair" | "history-send"

export type VerifiedFlashTransferRecord = {
  paymentHash: string
  senderWalletId: string
  recipientWalletId: string
}

const isDuplicateKeyError = (error: unknown): boolean =>
  (error as { code?: number } | null)?.code === 11000

/**
 * Records a proven Flash-to-Flash transfer. First writer wins: a hash is paid
 * once, so a second record for it carries no new information, and a
 * conflicting one must never overwrite the first.
 */
export const recordVerifiedFlashTransfer = async ({
  paymentHash,
  senderWalletId,
  recipientWalletId,
  source,
}: VerifiedFlashTransferRecord & { source: VerifiedFlashTransferSource }): Promise<
  true | RepositoryError
> => {
  try {
    await VerifiedFlashTransfer.create({
      paymentHash: paymentHash.toLowerCase(),
      senderWalletId,
      recipientWalletId,
      source,
      createdAt: new Date(),
    })
    return true
  } catch (error) {
    if (isDuplicateKeyError(error)) return true
    return parseRepositoryError(error)
  }
}

export const findVerifiedFlashTransfer = async (
  paymentHash: string,
): Promise<VerifiedFlashTransferRecord | undefined | RepositoryError> => {
  try {
    const row = await VerifiedFlashTransfer.findOne(
      { paymentHash: { $eq: paymentHash.toLowerCase() } },
      { _id: 0, paymentHash: 1, senderWalletId: 1, recipientWalletId: 1 },
    ).lean()
    if (!row) return undefined
    return {
      paymentHash: row.paymentHash,
      senderWalletId: row.senderWalletId,
      recipientWalletId: row.recipientWalletId,
    }
  } catch (error) {
    return parseRepositoryError(error)
  }
}
