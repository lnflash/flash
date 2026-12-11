import { claimOutcome } from "@services/mongoose/grid-webhook-events"

const now = new Date("2026-12-11T12:00:00.000Z")

const claimedSecondsAgo = (seconds: number) => ({
  state: "processing" as const,
  claimedAt: new Date(now.getTime() - seconds * 1000),
})

describe("claimOutcome", () => {
  it("has no claim to report when there is no row", () => {
    expect(claimOutcome(undefined, now)).toBe("claimed")
  })

  it("reports done for a finished event", () => {
    expect(
      claimOutcome({ state: "done", claimedAt: claimedSecondsAgo(300).claimedAt }, now),
    ).toBe("done")
  })

  it("reports in-flight for a claim that is 119 seconds old", () => {
    expect(claimOutcome(claimedSecondsAgo(119), now)).toBe("in-flight")
  })

  it("reports reclaimed for a claim that is 121 seconds old", () => {
    expect(claimOutcome(claimedSecondsAgo(121), now)).toBe("reclaimed")
  })
})
