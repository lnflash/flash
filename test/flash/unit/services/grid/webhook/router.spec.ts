import { KeyObject, generateKeyPairSync, sign } from "crypto"

import { dispatchGridEvent } from "@services/grid/webhook/dispatch"
import { handleGridWebhook } from "@services/grid/webhook/router"
import {
  claimEvent,
  markEventDone,
  releaseEvent,
} from "@services/mongoose/grid-webhook-events"

const keys = generateKeyPairSync("ec", { namedCurve: "P-256" })
const PUBLIC_PEM = keys.publicKey.export({ type: "spki", format: "pem" }).toString()

const mockGridConfig = {
  enabled: true,
  webhook: { publicKey: PUBLIC_PEM },
}

jest.mock("@config", () => ({
  ...jest.requireActual("@config"),
  get GridConfig() {
    return mockGridConfig
  },
}))

jest.mock("@services/mongoose/grid-webhook-events", () => ({
  claimEvent: jest.fn(),
  markEventDone: jest.fn(),
  releaseEvent: jest.fn(),
}))

jest.mock("@services/grid/webhook/dispatch", () => ({
  dispatchGridEvent: jest.fn(),
}))

const mockedClaim = claimEvent as jest.MockedFunction<typeof claimEvent>
const mockedDone = markEventDone as jest.MockedFunction<typeof markEventDone>
const mockedRelease = releaseEvent as jest.MockedFunction<typeof releaseEvent>
const mockedDispatch = dispatchGridEvent as jest.MockedFunction<typeof dispatchGridEvent>

const NOW = new Date("2026-12-11T12:00:00.000Z")

const envelope = (timestamp = "2026-12-11T11:59:00.000Z") => ({
  id: "Webhook:00000000-0000-0000-0000-000000000001",
  type: "CARD.STATUS_CHANGE",
  timestamp,
  data: { id: "Card:00000000-0000-0000-0000-000000000001" },
})

const signed = (body: object, privateKey: KeyObject = keys.privateKey) => {
  const raw = Buffer.from(JSON.stringify(body), "utf8")
  const s = sign("sha256", raw, { key: privateKey, dsaEncoding: "der" }).toString(
    "base64",
  )
  return { raw, header: JSON.stringify({ v: 1, s }) }
}

const anyRepositoryCall = () =>
  mockedClaim.mock.calls.length +
  mockedDone.mock.calls.length +
  mockedRelease.mock.calls.length

beforeEach(() => {
  jest.clearAllMocks()
  mockGridConfig.enabled = true
  mockGridConfig.webhook.publicKey = PUBLIC_PEM
  mockedDone.mockResolvedValue(true)
  mockedRelease.mockResolvedValue(true)
  mockedDispatch.mockResolvedValue(true)
})

describe("handleGridWebhook", () => {
  it("answers 503 when the switch is off, before anything else", async () => {
    mockGridConfig.enabled = false
    const { raw, header } = signed(envelope())
    expect(await handleGridWebhook({ raw, header, now: NOW })).toBe(503)
    expect(anyRepositoryCall()).toBe(0)
    expect(mockedDispatch).not.toHaveBeenCalled()
  })

  it("answers 401 to an unsigned body with no repository call", async () => {
    const raw = Buffer.from(JSON.stringify(envelope()), "utf8")
    expect(await handleGridWebhook({ raw, header: undefined, now: NOW })).toBe(401)
    expect(anyRepositoryCall()).toBe(0)
    expect(mockedDispatch).not.toHaveBeenCalled()
  })

  it("answers 401 to a body signed by another key with no repository call", async () => {
    const other = generateKeyPairSync("ec", { namedCurve: "P-256" })
    const { raw, header } = signed(envelope(), other.privateKey)
    expect(await handleGridWebhook({ raw, header, now: NOW })).toBe(401)
    expect(anyRepositoryCall()).toBe(0)
  })

  it("answers 401 when no public key is configured", async () => {
    mockGridConfig.webhook.publicKey = ""
    const { raw, header } = signed(envelope())
    expect(await handleGridWebhook({ raw, header, now: NOW })).toBe(401)
    expect(anyRepositoryCall()).toBe(0)
  })

  it("answers 400 to a signed body that is not an envelope", async () => {
    for (const body of [
      { type: "X", timestamp: "2026-12-11T11:59:00.000Z" },
      { id: "Webhook:1", timestamp: "2026-12-11T11:59:00.000Z" },
      { id: "Webhook:1", type: "X" },
      { id: "Webhook:1", type: "X", timestamp: "not a date" },
    ]) {
      const { raw, header } = signed(body)
      expect(await handleGridWebhook({ raw, header, now: NOW })).toBe(400)
    }
    const raw = Buffer.from("not json", "utf8")
    const s = sign("sha256", raw, { key: keys.privateKey, dsaEncoding: "der" })
    expect(await handleGridWebhook({ raw, header: s.toString("base64"), now: NOW })).toBe(
      400,
    )
    expect(anyRepositoryCall()).toBe(0)
  })

  it("answers 200 to a 30-day-old event with no claim and no dispatch", async () => {
    const old = new Date(NOW.getTime() - 30 * 24 * 60 * 60 * 1000).toISOString()
    const { raw, header } = signed(envelope(old))
    expect(await handleGridWebhook({ raw, header, now: NOW })).toBe(200)
    expect(anyRepositoryCall()).toBe(0)
    expect(mockedDispatch).not.toHaveBeenCalled()
  })

  it("answers 200 to a done event without dispatch", async () => {
    mockedClaim.mockResolvedValue("done")
    const { raw, header } = signed(envelope())
    expect(await handleGridWebhook({ raw, header, now: NOW })).toBe(200)
    expect(mockedDispatch).not.toHaveBeenCalled()
    expect(mockedDone).not.toHaveBeenCalled()
  })

  it("answers 500 to an in-flight event without dispatch", async () => {
    mockedClaim.mockResolvedValue("in-flight")
    const { raw, header } = signed(envelope())
    expect(await handleGridWebhook({ raw, header, now: NOW })).toBe(500)
    expect(mockedDispatch).not.toHaveBeenCalled()
    expect(mockedRelease).not.toHaveBeenCalled()
  })

  it("dispatches a reclaimed event", async () => {
    mockedClaim.mockResolvedValue("reclaimed")
    const { raw, header } = signed(envelope())
    expect(await handleGridWebhook({ raw, header, now: NOW })).toBe(200)
    expect(mockedDispatch).toHaveBeenCalledTimes(1)
    expect(mockedDone).toHaveBeenCalledWith(envelope().id)
  })

  it("claims with the event id, type and now, then dispatches and marks done", async () => {
    mockedClaim.mockResolvedValue("claimed")
    const { raw, header } = signed(envelope())
    expect(await handleGridWebhook({ raw, header, now: NOW })).toBe(200)
    expect(mockedClaim).toHaveBeenCalledWith({
      eventId: envelope().id,
      type: envelope().type,
      now: NOW,
    })
    expect(mockedDispatch).toHaveBeenCalledWith(envelope())
    expect(mockedDone).toHaveBeenCalledWith(envelope().id)
    expect(mockedRelease).not.toHaveBeenCalled()
  })

  it("releases the claim and answers 500 when dispatch returns an error", async () => {
    mockedClaim.mockResolvedValue("claimed")
    mockedDispatch.mockResolvedValue(new Error("boom"))
    const { raw, header } = signed(envelope())
    expect(await handleGridWebhook({ raw, header, now: NOW })).toBe(500)
    expect(mockedRelease).toHaveBeenCalledWith(envelope().id)
    expect(mockedDone).not.toHaveBeenCalled()
  })

  it("releases the claim and answers 500 when dispatch throws", async () => {
    mockedClaim.mockResolvedValue("claimed")
    mockedDispatch.mockRejectedValue(new Error("boom"))
    const { raw, header } = signed(envelope())
    expect(await handleGridWebhook({ raw, header, now: NOW })).toBe(500)
    expect(mockedRelease).toHaveBeenCalledWith(envelope().id)
  })

  it("answers 500 without dispatch when the claim fails", async () => {
    mockedClaim.mockResolvedValue(new Error("db down"))
    const { raw, header } = signed(envelope())
    expect(await handleGridWebhook({ raw, header, now: NOW })).toBe(500)
    expect(mockedDispatch).not.toHaveBeenCalled()
  })
})
