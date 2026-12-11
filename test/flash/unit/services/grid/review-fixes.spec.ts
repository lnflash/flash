import { GridApiError } from "@services/grid/errors"
import { claimEvent, markEventDone } from "@services/mongoose/grid-webhook-events"
import { GridWebhookEvent } from "@services/mongoose/schema"

jest.mock("@services/mongoose/schema", () => ({
  ensureGridIndexes: async () => undefined,
  GridWebhookEvent: {
    create: jest.fn(),
    findOneAndUpdate: jest.fn(),
    findOne: jest.fn(),
    updateOne: jest.fn(),
    deleteOne: jest.fn(),
  },
}))

const model = GridWebhookEvent as unknown as Record<string, jest.Mock>
const NOW = new Date("2026-12-11T12:00:00.000Z")

beforeEach(() => jest.clearAllMocks())

describe("claimEvent", () => {
  it("answers in-flight, never claimed, when the row vanished after the duplicate", async () => {
    // A holder released the row (failed dispatch) between our insert and our read.
    model.create.mockRejectedValue({ code: 11000 })
    model.findOneAndUpdate.mockResolvedValue(null)
    model.findOne.mockResolvedValue(null)
    expect(await claimEvent({ eventId: "Webhook:1", type: "X", now: NOW })).toBe(
      "in-flight",
    )
  })

  it("answers claimed only when its own insert made the row", async () => {
    model.create.mockResolvedValue({})
    expect(await claimEvent({ eventId: "Webhook:1", type: "X", now: NOW })).toBe(
      "claimed",
    )
  })
})

describe("markEventDone", () => {
  it("is an error when no claim row matched", async () => {
    model.updateOne.mockResolvedValue({ matchedCount: 0, modifiedCount: 0 })
    expect(await markEventDone("Webhook:1")).toBeInstanceOf(Error)
  })

  it("is true when the claim row was marked", async () => {
    model.updateOne.mockResolvedValue({ matchedCount: 1, modifiedCount: 1 })
    expect(await markEventDone("Webhook:1")).toBe(true)
  })
})

describe("GridApiError", () => {
  it("keeps the provider's reason readable but never copies it", () => {
    const reason = "email holder.secret@getflash.io is not deliverable"
    const error = new GridApiError({ status: 400, code: "INVALID_INPUT", reason })
    expect(error.reason).toBe(reason)
    expect(error.code).toBe("INVALID_INPUT")
    expect(Object.keys(error)).not.toContain("reason")
    expect(JSON.stringify({ ...error })).not.toContain("holder.secret")
    expect(JSON.stringify({ err: Object.assign({}, error) })).not.toContain("deliverable")
    expect(error.message).not.toContain("deliverable")
  })
})
