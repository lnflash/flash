import { isLive, isNewer, issueKeyFor } from "@services/mongoose/grid-cards"

describe("isNewer", () => {
  it("writes when the incoming timestamp is newer", () => {
    expect(
      isNewer(new Date("2026-12-11T00:00:02.000Z"), new Date("2026-12-11T00:00:01.000Z")),
    ).toBe(true)
  })

  it("does not write when the incoming timestamp is older", () => {
    expect(
      isNewer(new Date("2026-12-11T00:00:00.000Z"), new Date("2026-12-11T00:00:01.000Z")),
    ).toBe(false)
  })

  it("does not write when the timestamps are equal", () => {
    const at = new Date("2026-12-11T00:00:01.000Z")
    expect(isNewer(at, at)).toBe(false)
  })

  it("writes when nothing is stored", () => {
    expect(isNewer(new Date("2026-12-11T00:00:01.000Z"), undefined)).toBe(true)
  })
})

describe("isLive", () => {
  it("treats every non-closed status as live", () => {
    expect(isLive("PENDING_KYC")).toBe(true)
    expect(isLive("PROCESSING")).toBe(true)
    expect(isLive("PENDING_AUTH")).toBe(true)
    expect(isLive("ACTIVE")).toBe(true)
    expect(isLive("FROZEN")).toBe(true)
  })

  it("treats CLOSED as not live", () => {
    expect(isLive("CLOSED")).toBe(false)
  })
})

describe("issueKeyFor", () => {
  it("names the key from the account and the attempt number", () => {
    expect(issueKeyFor("a", 1)).toBe("flash-card-a-1")
  })
})
