const mockGetApiInvite = jest.fn()
jest.mock("@app/invite/get-api-invite", () => ({
  getApiInvite: (args: unknown) => mockGetApiInvite(args),
}))

import { CouldNotFindError } from "@domain/errors"
import InviteQuery from "@graphql/public/root/query/invite"

const CALLER = "507f1f77bcf86cd799439011"
const CLIENT = { some: "capabilities" }

const resolveInvite = (id: string) => {
  const query = InviteQuery as unknown as {
    resolve: (
      source: null,
      args: { id: string },
      context: unknown,
      info: never,
    ) => Promise<Record<string, unknown>>
  }
  return query.resolve(
    null,
    { id },
    { domainAccount: { id: CALLER }, cashWalletClientCapabilities: CLIENT },
    undefined as never,
  )
}

describe("invite query", () => {
  beforeEach(() => jest.clearAllMocks())

  it("asks for the caller's own invite and returns it", async () => {
    mockGetApiInvite.mockResolvedValue({
      id: "invite-1",
      status: "ACCEPTED",
      walletId: "wallet-1",
      createdAt: new Date("2026-12-01T00:00:00Z"),
      expiresAt: new Date("2026-12-02T00:00:00Z"),
    })

    await expect(resolveInvite("invite-1")).resolves.toEqual({
      id: "invite-1",
      status: "ACCEPTED",
      walletId: "wallet-1",
      createdAt: "2026-12-01T00:00:00.000Z",
      expiresAt: "2026-12-02T00:00:00.000Z",
    })
    expect(mockGetApiInvite).toHaveBeenCalledWith({
      inviterId: CALLER,
      inviteId: "invite-1",
      client: CLIENT,
    })
  })

  it("throws when the invite is not the caller's", async () => {
    mockGetApiInvite.mockResolvedValue(new CouldNotFindError("Invite not found"))
    await expect(resolveInvite("invite-2")).rejects.toThrow()
  })
})
