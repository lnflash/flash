import { getEdgeAddresses } from "@app/accounts/edge-addresses"
import { UnknownRepositoryError } from "@domain/errors"

const mockLocked = jest.fn()
const mockByIds = jest.fn()
const mockIpsOfAccounts = jest.fn()
const mockUsesOfIps = jest.fn()

jest.mock("@services/mongoose", () => ({
  AccountsRepository: () => ({
    listLockedSince: (args: unknown) => mockLocked(args),
    listByIds: (ids: AccountId[]) => mockByIds(ids),
  }),
}))
jest.mock("@services/mongoose/accounts-ips", () => ({
  AccountsIpsRepository: () => ({
    listByAccountIds: (ids: AccountId[]) => mockIpsOfAccounts(ids),
    listByIps: (ips: IpAddress[]) => mockUsesOfIps(ips),
  }),
}))
jest.mock("@app/accounts/record-abuse-strike", () => ({
  AUTO_LOCK_COMMENT_PREFIX: "auto-lock:",
}))

const HOUR = 3_600_000
const DAY = 24 * HOUR
const ago = (ms: number) => new Date(Date.now() - ms)

const IP = "203.0.113.7" as IpAddress

const autoLock = (at: Date) => ({
  status: "locked",
  updatedAt: at,
  comment: "auto-lock: repeated internal-target; review before unlocking",
})

type Row = { id: string; age: number; ips: Record<string, Date>; history: unknown[] }

const mallory = (over: Partial<Row> = {}): Row => ({
  id: "mallory",
  age: 2 * HOUR,
  ips: { [IP]: ago(HOUR) },
  history: [{ status: "active", updatedAt: ago(2 * HOUR) }, autoLock(ago(HOUR))],
  ...over,
})
const other = (over: Partial<Row> = {}): Row => ({
  id: "other",
  age: 90 * DAY,
  ips: { [IP]: ago(40 * DAY) },
  history: [{ status: "active", updatedAt: ago(90 * DAY) }],
  ...over,
})

const given = (...rows: Row[]) => {
  const accounts = rows.map(({ id, age, history }) => ({
    id,
    createdAt: ago(age),
    statusHistory: history,
    status: (history[history.length - 1] as { status: string }).status,
  }))
  const uses = rows.flatMap(({ id, ips }) =>
    Object.entries(ips).map(([ip, lastConnection]) => ({
      accountId: id,
      ip,
      lastConnection,
    })),
  )
  mockLocked.mockResolvedValue(accounts.filter(({ status }) => status === "locked"))
  mockByIds.mockImplementation(async (ids: string[]) =>
    accounts.filter(({ id }) => ids.includes(id)),
  )
  mockIpsOfAccounts.mockImplementation(async (ids: string[]) =>
    uses.filter(({ accountId }) => ids.includes(accountId)),
  )
  mockUsesOfIps.mockImplementation(async (ips: string[]) =>
    uses.filter(({ ip }) => ips.includes(ip)),
  )
}

const list = async (ask: string[] = []) => {
  const result = await getEdgeAddresses(ask as IpAddress[])
  if (result instanceof Error) throw result
  return { locked: result.locked.map(({ ip }) => ip), customers: result.customers }
}

describe("getEdgeAddresses", () => {
  it("lists the address of a new account that was locked automatically", async () => {
    const lockedAt = ago(HOUR)
    given(mallory({ history: [autoLock(lockedAt)] }))

    expect(await getEdgeAddresses([])).toStrictEqual({
      locked: [{ ip: IP, lockedAt: lockedAt.toISOString() }],
      customers: [],
    })
  })

  it("leaves out an address that any other open account has used", async () => {
    given(mallory(), other())
    expect((await list()).locked).toStrictEqual([])

    given(mallory(), other({ age: HOUR }))
    expect((await list()).locked).toStrictEqual([])
  })

  it("lists an address with two such locks, though a new account there is open", async () => {
    const second = mallory({ id: "second", history: [autoLock(ago(2 * HOUR))] })

    given(mallory(), second, other({ age: HOUR }))
    expect((await list()).locked).toStrictEqual([IP])

    given(mallory(), second, other({ age: 8 * DAY }))
    expect((await list()).locked).toStrictEqual([])
  })

  it("keeps it listed when the open account later turns a week old", async () => {
    const lock = { ips: { [IP]: ago(9 * DAY) }, age: 10 * DAY }
    given(
      mallory({ ...lock, history: [autoLock(ago(9 * DAY))] }),
      mallory({ ...lock, id: "second", history: [autoLock(ago(9 * DAY))] }),
      other({ age: 9 * DAY }),
    )
    expect((await list()).locked).toStrictEqual([IP])
  })

  it("does not count a lock by hand as the second one", async () => {
    const byHand = { ...autoLock(ago(HOUR)), comment: "chargebacks" }
    given(mallory(), mallory({ id: "second", history: [byHand] }), other({ age: HOUR }))
    expect((await list()).locked).toStrictEqual([])
  })

  it("does not count other locked or closed accounts as users", async () => {
    given(mallory(), other({ history: [{ status: "closed", updatedAt: ago(DAY) }] }))
    expect((await list()).locked).toStrictEqual([IP])
  })

  it("leaves out the addresses of an account old enough to be a customer", async () => {
    given(mallory({ age: 31 * DAY }))
    expect((await list()).locked).toStrictEqual([])
  })

  it("leaves out addresses the account had not used in the day before the lock", async () => {
    given(mallory({ age: 5 * DAY, ips: { [IP]: ago(3 * DAY) } }))
    expect((await list()).locked).toStrictEqual([])
  })

  it("leaves out a lock by hand, a lifted lock and one from a month ago", async () => {
    given(mallory({ history: [{ ...autoLock(ago(HOUR)), comment: "chargebacks" }] }))
    expect((await list()).locked).toStrictEqual([])

    given(
      mallory({
        history: [
          autoLock(ago(2 * HOUR)),
          { status: "active", updatedAt: ago(HOUR) },
          { status: "locked", updatedAt: ago(HOUR), comment: "chargebacks" },
        ],
      }),
    )
    expect((await list()).locked).toStrictEqual([])

    given(
      mallory({
        age: 32 * DAY,
        ips: { [IP]: ago(31 * DAY) },
        history: [autoLock(ago(31 * DAY))],
      }),
    )
    expect((await list()).locked).toStrictEqual([])
  })

  it("keeps the address when a person adds a note to the lock", async () => {
    given(
      mallory({
        history: [
          autoLock(ago(HOUR)),
          { status: "locked", updatedAt: ago(1), comment: "reviewed" },
        ],
      }),
    )
    expect((await list()).locked).toStrictEqual([IP])
  })

  it("lists only public IPv4 addresses", async () => {
    const lastUse = ago(HOUR)
    given(
      mallory({
        ips: { "10.0.0.4": lastUse, "2001:db8::1": lastUse, "nonsense": lastUse },
      }),
    )
    expect((await list(["10.0.0.4", "", "x"])).locked).toStrictEqual([])
    expect(mockUsesOfIps).toHaveBeenLastCalledWith([])
  })

  it("says which of the asked addresses customers use", async () => {
    given(other())
    expect((await list([IP, "198.51.100.1"])).customers).toStrictEqual([IP])

    given(other({ age: 6 * DAY }))
    expect((await list([IP])).customers).toStrictEqual([])

    given(mallory())
    expect((await list([IP])).customers).toStrictEqual([])
  })

  it.each([
    ["locked accounts", mockLocked],
    ["their addresses", mockIpsOfAccounts],
    ["who uses an address", mockUsesOfIps],
    ["those accounts", mockByIds],
  ])("returns the error when it cannot read %s", async (_, mock) => {
    given(mallory())
    mock.mockResolvedValue(new UnknownRepositoryError("down"))
    expect(await getEdgeAddresses([])).toBeInstanceOf(UnknownRepositoryError)
  })
})
