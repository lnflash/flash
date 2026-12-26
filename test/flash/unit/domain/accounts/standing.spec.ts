import { accountStanding } from "@domain/accounts"

const at = (iso: string) => new Date(iso)

// `level` is given only where it is what the test is about. It is `rest`, not
// a default parameter, so that an undefined level stays undefined.
const standing = (statusHistory: unknown, ...level: unknown[]) =>
  accountStanding({
    level: (level.length ? level[0] : 1) as AccountLevel | undefined,
    statusHistory: statusHistory as AccountStatusHistory,
  })

describe("accountStanding", () => {
  describe("the status", () => {
    it.each(["active", "locked", "closed", "new", "pending"])(
      "is the last entry of the history: %s",
      (status) => {
        expect(standing([{ status: "new" }, { status }]).status).toBe(status)
      },
    )

    it.each([
      ["no history", undefined],
      ["an empty history", []],
      ["a history that is not a list", { status: "active" }],
      ["a last entry with no status", [{ status: "active" }, {}]],
      ["a last entry that is null", [{ status: "active" }, null]],
      ["a status that is not one of the five", [{ status: "ACTIVE" }]],
    ])("is unknown for %s", (_name, history) => {
      expect(standing(history)).toStrictEqual({
        status: "unknown",
        active: false,
        level: 1,
        lockedAt: null,
      })
    })
  })

  describe("active", () => {
    it("is true for the status active", () => {
      expect(standing([{ status: "active" }]).active).toBe(true)
    })

    it.each(["locked", "closed", "new", "pending"])("is false for %s", (status) => {
      expect(standing([{ status: "active" }, { status }]).active).toBe(false)
    })
  })

  describe("the level", () => {
    it.each([0, 1, 2, 3])("is the stored level %d", (level) => {
      expect(standing([{ status: "active" }], level).level).toBe(level)
    })

    it.each([
      ["no level", undefined],
      ["a null level", null],
      ["a level above 3", 4],
      ["a negative level", -1],
      ["a level that is not whole", 1.5],
      ["a level that is not a number", "3"],
    ])("is 0 for %s", (_name, level) => {
      expect(standing([{ status: "active" }], level).level).toBe(0)
    })
  })

  describe("lockedAt", () => {
    it("is null when the account is not locked, whatever came before", () => {
      const history = [
        { status: "locked", updatedAt: at("2026-04-01T00:00:00.000Z") },
        { status: "active", updatedAt: at("2026-04-02T00:00:00.000Z") },
      ]
      expect(standing(history).lockedAt).toBeNull()
      expect(standing([...history, { status: "closed" }]).lockedAt).toBeNull()
    })

    it("is the time of the first entry of the lock that holds now", () => {
      expect(
        standing([
          { status: "active", updatedAt: at("2026-03-01T00:00:00.000Z") },
          { status: "locked", updatedAt: at("2026-04-01T00:00:00.000Z") },
          { status: "active", updatedAt: at("2026-04-02T00:00:00.000Z") },
          { status: "locked", updatedAt: at("2026-06-01T08:30:00.000Z") },
          { status: "locked", updatedAt: at("2026-06-03T09:00:00.000Z") },
        ]).lockedAt,
      ).toStrictEqual(at("2026-06-01T08:30:00.000Z"))
    })

    it("is the time of the first entry when every entry is a lock", () => {
      expect(
        standing([
          { status: "locked", updatedAt: at("2026-05-01T00:00:00.000Z") },
          { status: "locked", updatedAt: at("2026-05-02T00:00:00.000Z") },
        ]).lockedAt,
      ).toStrictEqual(at("2026-05-01T00:00:00.000Z"))
    })

    it("is null when the entry that began the lock has no readable time", () => {
      expect(standing([{ status: "locked" }]).lockedAt).toBeNull()
      expect(
        standing([{ status: "locked", updatedAt: new Date("not a date") }]).lockedAt,
      ).toBeNull()
      expect(
        standing([{ status: "locked", updatedAt: "2026-05-01T00:00:00.000Z" }]).lockedAt,
      ).toBeNull()
    })
  })
})
