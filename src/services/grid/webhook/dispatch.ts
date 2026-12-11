import { CouldNotFindError } from "@domain/errors"
import { gridApi } from "@services/grid"
import { GridCard, GridCardTransaction, GridWebhookEnvelope } from "@services/grid/types"
import { baseLogger } from "@services/logger"
import {
  findCardholderByCustomerId,
  updateCardholderKyc,
} from "@services/mongoose/grid-cardholders"
import { applyCardUpdate } from "@services/mongoose/grid-cards"

import { sendVirtualCardPushBestEffort } from "@app/virtual-card/send-push"

const logger = baseLogger.child({ module: "grid-webhook-dispatch" })

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const idOf = (data: unknown): string | undefined => {
  if (!isRecord(data)) return undefined
  return typeof data.id === "string" && data.id.length > 0 ? data.id : undefined
}

const asCard = (data: unknown): GridCard | undefined => {
  if (!isRecord(data)) return undefined
  const { id, status, last4, expMonth, expYear, updatedAt } = data
  if (typeof id !== "string" || id.length === 0) return undefined
  if (typeof status !== "string" || typeof last4 !== "string") return undefined
  if (typeof expMonth !== "number" || typeof expYear !== "number") return undefined
  if (typeof updatedAt !== "string" && !(updatedAt instanceof Date)) return undefined
  return data as unknown as GridCard
}

const asTransaction = (data: unknown): GridCardTransaction | undefined => {
  if (!isRecord(data)) return undefined
  if (typeof data.customerId !== "string" || data.customerId.length === 0) {
    return undefined
  }
  if (!isRecord(data.merchant) || typeof data.merchant.descriptor !== "string") {
    return undefined
  }
  if (
    !isRecord(data.authorizedAmount) ||
    typeof data.authorizedAmount.amount !== "number"
  ) {
    return undefined
  }
  return data as unknown as GridCardTransaction
}

// An event for a customer we do not hold (a provider-side customer with no cardholder row)
// is acknowledged, never retried: no retry can make the row appear. Type and id only.
const unknownCustomer = (envelope: GridWebhookEnvelope): true => {
  logger.info(
    { eventType: envelope.type, eventId: envelope.id },
    "grid webhook event for an unknown customer",
  )
  return true
}

const applyKycEvent = async (envelope: GridWebhookEnvelope): Promise<true | Error> => {
  const customerId = idOf(envelope.data)
  if (customerId === undefined) return true

  const cardholder = await findCardholderByCustomerId(customerId)
  if (cardholder instanceof CouldNotFindError) return unknownCustomer(envelope)
  if (cardholder instanceof Error) return cardholder

  // The event is only a nudge: read the status Grid reports now, never the one in the
  // payload, so a late event cannot undo a newer status.
  const customer = await gridApi().getCustomer(customerId)
  if (customer instanceof Error) return customer

  const stored = await updateCardholderKyc(customerId, customer.kycStatus)
  if (stored instanceof CouldNotFindError) return unknownCustomer(envelope)
  if (stored instanceof Error) return stored
  return true
}

const applyCardEvent = async (data: unknown): Promise<true | Error> => {
  const card = asCard(data)
  if (card === undefined) return true

  const applied = await applyCardUpdate(card.id, card)
  if (applied instanceof Error) return applied
  // false means no stored row carries this id yet (the event beat attachCardId) or the
  // event is older than what we hold. Both are ordinary: the next card read repairs.
  return true
}

const applyTransactionEvent = async (
  envelope: GridWebhookEnvelope,
): Promise<true | Error> => {
  const transaction = asTransaction(envelope.data)
  if (transaction === undefined) return true

  const cardholder = await findCardholderByCustomerId(transaction.customerId)
  if (cardholder instanceof CouldNotFindError) return unknownCustomer(envelope)
  if (cardholder instanceof Error) return cardholder

  try {
    await sendVirtualCardPushBestEffort({
      accountId: cardholder.accountId,
      transaction,
    })
  } catch (error) {
    // A push is best effort: it must never make the router retry an already applied event.
    // The error's name only: a whole error object can carry request or response text.
    logger.warn(
      {
        eventId: envelope.id,
        errorName: error instanceof Error ? error.name : "unknown",
      },
      "grid card push failed",
    )
  }
  return true
}

// Applies one verified, claimed event. `true` marks the event done; an Error makes the
// router release the claim and answer 500 so Grid delivers it again.
export const dispatchGridEvent = async (
  envelope: GridWebhookEnvelope,
): Promise<true | Error> => {
  if (envelope.type.startsWith("CUSTOMER.KYC")) {
    return applyKycEvent(envelope)
  }

  switch (envelope.type) {
    case "CARD.STATUS_CHANGE":
      return applyCardEvent(envelope.data)
    case "CARD_TRANSACTION.AUTHORIZED":
    case "CARD_TRANSACTION.DECLINED":
      return applyTransactionEvent(envelope)
    default:
      return true
  }
}
