import {
  applyCardUpdate,
  attachCardId,
  countClosed,
  DuplicateKeyError,
  GridCardSnapshot,
  insertPending,
  issueKeyFor,
} from "@services/mongoose/grid-cards"
import {
  claimEvent,
  markEventDone,
  releaseEvent,
} from "@services/mongoose/grid-webhook-events"
import { GridCard as GridCardModel, GridWebhookEvent } from "@services/mongoose/schema"

const accountIds: string[] = []
const eventIds: string[] = []
let seq = 0

const nextSuffix = () => `${Date.now()}-${seq++}`

const newAccountId = () => {
  const accountId = `acct-${nextSuffix()}`
  accountIds.push(accountId)
  return accountId
}

const newEventId = () => {
  const eventId = `evt-${nextSuffix()}`
  eventIds.push(eventId)
  return eventId
}

const card = (
  id: string,
  overrides: Partial<Omit<GridCardSnapshot, "id">> = {},
): GridCardSnapshot => ({
  id,
  status: "ACTIVE",
  last4: "4242",
  expMonth: 12,
  expYear: 2030,
  updatedAt: "2026-12-11T00:00:01.000Z",
  ...overrides,
})

describe("grid card store", () => {
  afterAll(async () => {
    await GridCardModel.deleteMany({ accountId: { $in: accountIds } })
  })

  it("rejects a second pending issue while a PENDING row is live", async () => {
    const accountId = newAccountId()
    const first = await insertPending(accountId, issueKeyFor(accountId, 1))
    expect(first).not.toBeInstanceOf(Error)

    const second = await insertPending(accountId, issueKeyFor(accountId, 2))
    expect(second).toBeInstanceOf(DuplicateKeyError)
  })

  it("rejects a second pending issue while a PENDING_AUTH row is live", async () => {
    const accountId = newAccountId()
    const issueKey = issueKeyFor(accountId, 1)
    expect(await insertPending(accountId, issueKey)).not.toBeInstanceOf(Error)
    expect(
      await attachCardId(issueKey, card("card-pending-auth", { status: "PENDING_AUTH" })),
    ).not.toBeInstanceOf(Error)

    const second = await insertPending(accountId, issueKeyFor(accountId, 2))
    expect(second).toBeInstanceOf(DuplicateKeyError)
  })

  it("rejects the issue key of a closed row", async () => {
    const accountId = newAccountId()
    const issueKey = issueKeyFor(accountId, 1)
    expect(await insertPending(accountId, issueKey)).not.toBeInstanceOf(Error)
    expect(await attachCardId(issueKey, card("card-closed-key"))).not.toBeInstanceOf(
      Error,
    )
    expect(
      await applyCardUpdate(
        "card-closed-key",
        card("card-closed-key", {
          status: "CLOSED",
          updatedAt: "2026-12-11T00:00:02.000Z",
        }),
      ),
    ).toBe(true)

    const again = await insertPending(accountId, issueKey)
    expect(again).toBeInstanceOf(DuplicateKeyError)
  })

  it("counts a closed row and allows a new key after the live row closes", async () => {
    const accountId = newAccountId()
    const firstKey = issueKeyFor(accountId, 1)
    expect(await insertPending(accountId, firstKey)).not.toBeInstanceOf(Error)
    expect(await attachCardId(firstKey, card("card-close-live"))).not.toBeInstanceOf(
      Error,
    )
    expect(
      await applyCardUpdate(
        "card-close-live",
        card("card-close-live", {
          status: "CLOSED",
          updatedAt: "2026-12-11T00:00:02.000Z",
        }),
      ),
    ).toBe(true)

    expect(await countClosed(accountId)).toBe(1)
    expect(await insertPending(accountId, issueKeyFor(accountId, 2))).not.toBeInstanceOf(
      Error,
    )
  })

  it("attaches the same card id twice without creating another row", async () => {
    const accountId = newAccountId()
    const issueKey = issueKeyFor(accountId, 1)
    expect(await insertPending(accountId, issueKey)).not.toBeInstanceOf(Error)

    const snapshot = card("card-attach-twice")
    expect(await attachCardId(issueKey, snapshot)).not.toBeInstanceOf(Error)
    expect(await attachCardId(issueKey, snapshot)).not.toBeInstanceOf(Error)

    const rows = await GridCardModel.countDocuments({
      accountId,
      cardId: "card-attach-twice",
    })
    expect(rows).toBe(1)
  })

  it("keeps the newer status when an older card update arrives after it", async () => {
    const accountId = newAccountId()
    const issueKey = issueKeyFor(accountId, 1)
    expect(await insertPending(accountId, issueKey)).not.toBeInstanceOf(Error)

    expect(
      await attachCardId(
        issueKey,
        card("card-update-order", {
          status: "ACTIVE",
          updatedAt: "2026-12-11T00:00:02.000Z",
        }),
      ),
    ).not.toBeInstanceOf(Error)
    expect(
      await attachCardId(
        issueKey,
        card("card-update-order", {
          status: "FROZEN",
          updatedAt: "2026-12-11T00:00:01.000Z",
        }),
      ),
    ).not.toBeInstanceOf(Error)

    const row = await GridCardModel.findOne({ accountId })
    expect(row?.status).toBe("ACTIVE")
  })

  it("refuses to attach a different card id", async () => {
    const accountId = newAccountId()
    const issueKey = issueKeyFor(accountId, 1)
    expect(await insertPending(accountId, issueKey)).not.toBeInstanceOf(Error)
    expect(await attachCardId(issueKey, card("card-first"))).not.toBeInstanceOf(Error)

    const result = await attachCardId(issueKey, card("card-second"))
    expect(result).toBeInstanceOf(Error)

    const row = await GridCardModel.findOne({ accountId })
    expect(row?.cardId).toBe("card-first")
  })
})

describe("grid webhook event claims", () => {
  afterAll(async () => {
    await GridWebhookEvent.deleteMany({ eventId: { $in: eventIds } })
  })

  it("reports in-flight twice and done after the event is marked", async () => {
    const eventId = newEventId()
    const now = new Date()
    const args = { eventId, type: "CARD.STATUS_CHANGE", now }

    expect(await claimEvent(args)).toBe("claimed")
    expect(await claimEvent(args)).toBe("in-flight")

    expect(await markEventDone(eventId)).toBe(true)
    expect(await claimEvent(args)).toBe("done")
  })

  it("reclaims a claim that is 121 seconds old", async () => {
    const eventId = newEventId()
    const now = new Date()
    const old = new Date(now.getTime() - 121 * 1000)
    const type = "CARD.STATUS_CHANGE"

    expect(await claimEvent({ eventId, type, now: old })).toBe("claimed")
    expect(await claimEvent({ eventId, type, now })).toBe("reclaimed")
  })

  it("lets a released event be claimed again", async () => {
    const eventId = newEventId()
    const now = new Date()
    const args = { eventId, type: "CARD.STATUS_CHANGE", now }

    expect(await claimEvent(args)).toBe("claimed")
    expect(await releaseEvent(eventId)).toBe(true)
    expect(await claimEvent(args)).toBe("claimed")
  })
})
