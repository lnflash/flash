import { GridWebhookEvent, IGridWebhookEventRecord, ensureGridIndexes } from "./schema"

export type ClaimOutcome = "claimed" | "reclaimed" | "done" | "in-flight"

const CLAIM_STALE_MS = 120 * 1000

const toError = (error: unknown): Error =>
  error instanceof Error ? error : new Error(String(error))

const isDuplicateKey = (error: unknown): boolean =>
  typeof error === "object" &&
  error !== null &&
  (error as { code?: unknown }).code === 11000

export const claimOutcome = (
  row: Pick<IGridWebhookEventRecord, "state" | "claimedAt"> | null | undefined,
  now: Date,
): ClaimOutcome => {
  if (!row) return "claimed"
  if (row.state === "done") return "done"
  if (!row.claimedAt) return "in-flight"
  const age = now.getTime() - new Date(row.claimedAt).getTime()
  return age > CLAIM_STALE_MS ? "reclaimed" : "in-flight"
}

export const claimEvent = async ({
  eventId,
  type,
  now,
}: {
  eventId: string
  type: string
  now: Date
}): Promise<ClaimOutcome | Error> => {
  try {
    await ensureGridIndexes()
    try {
      await GridWebhookEvent.create({
        eventId,
        type,
        state: "processing",
        claimedAt: now,
      })
      return "claimed"
    } catch (error) {
      if (!isDuplicateKey(error)) return toError(error)
    }

    const staleBefore = new Date(now.getTime() - CLAIM_STALE_MS)
    const reclaimed = await GridWebhookEvent.findOneAndUpdate(
      {
        eventId: { $eq: eventId },
        state: "processing",
        claimedAt: { $lt: staleBefore },
      },
      { $set: { claimedAt: now } },
      { new: true },
    )
    if (reclaimed) return "reclaimed"

    const row = await GridWebhookEvent.findOne({ eventId: { $eq: eventId } })
    return claimOutcome(row, now)
  } catch (error) {
    return toError(error)
  }
}

export const markEventDone = async (eventId: string): Promise<true | Error> => {
  try {
    await ensureGridIndexes()
    await GridWebhookEvent.updateOne(
      { eventId: { $eq: eventId } },
      { $set: { state: "done" } },
    )
    return true
  } catch (error) {
    return toError(error)
  }
}

export const releaseEvent = async (eventId: string): Promise<true | Error> => {
  try {
    await ensureGridIndexes()
    await GridWebhookEvent.deleteOne({ eventId: { $eq: eventId } })
    return true
  } catch (error) {
    return toError(error)
  }
}
