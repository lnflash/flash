import { CouldNotFindError } from "@domain/errors"

import {
  GridCardholder,
  IGridCardholderConsent,
  IGridCardholderRecord,
  ensureGridIndexes,
} from "./schema"
import { parseRepositoryError } from "./utils"

export type CreateCardholderInput = {
  accountId: string
  customerId: string
  internalAccountId?: string
  kycStatus: string
  consents?: IGridCardholderConsent[]
}

export const createCardholder = async (
  data: CreateCardholderInput,
): Promise<IGridCardholderRecord | Error> => {
  try {
    await ensureGridIndexes()
    return await GridCardholder.create({
      ...data,
      consents: data.consents ?? [],
      createdAt: new Date(),
      updatedAt: new Date(),
    })
  } catch (error) {
    return parseRepositoryError(error)
  }
}

export const findCardholderByAccountId = async (
  accountId: string,
): Promise<IGridCardholderRecord | Error> => {
  try {
    const record = await GridCardholder.findOne({ accountId: { $eq: accountId } })
    return record || new CouldNotFindError("Cardholder not found")
  } catch (error) {
    return parseRepositoryError(error)
  }
}

export const findCardholderByCustomerId = async (
  customerId: string,
): Promise<IGridCardholderRecord | Error> => {
  try {
    const record = await GridCardholder.findOne({ customerId: { $eq: customerId } })
    return record || new CouldNotFindError("Cardholder not found")
  } catch (error) {
    return parseRepositoryError(error)
  }
}

export const updateCardholderKyc = async (
  customerId: string,
  kycStatus: string,
): Promise<IGridCardholderRecord | Error> => {
  try {
    await ensureGridIndexes()
    const record = await GridCardholder.findOneAndUpdate(
      { customerId: { $eq: customerId } },
      { $set: { kycStatus, updatedAt: new Date() } },
      { new: true },
    )
    return record || new CouldNotFindError("Cardholder not found")
  } catch (error) {
    return parseRepositoryError(error)
  }
}

// Sets the dollar account only when none is stored (missing, null or empty), in one atomic
// update, and returns the row as stored: a second writer with another id gets the first id.
export const setCardholderDollarAccount = async (
  customerId: string,
  internalAccountId: string,
): Promise<IGridCardholderRecord | Error> => {
  try {
    await ensureGridIndexes()
    const record = await GridCardholder.findOneAndUpdate(
      { customerId: { $eq: customerId }, internalAccountId: { $in: [null, ""] } },
      { $set: { internalAccountId, updatedAt: new Date() } },
      { new: true },
    )
    if (record) return record
    const stored = await GridCardholder.findOne({ customerId: { $eq: customerId } })
    return stored || new CouldNotFindError("Cardholder not found")
  } catch (error) {
    return parseRepositoryError(error)
  }
}
