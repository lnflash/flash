const mockCreateInvite = jest.fn()
jest.mock("@app/invite", () => ({
  createInvite: (args: unknown) => mockCreateInvite(args),
}))

import CreateInviteMutation from "@graphql/public/root/mutation/create-invite"

const ACCOUNT_ID = "507f1f77bcf86cd799439011"

const resolveCreate = (sessionId: string | undefined) => {
  const mutation = CreateInviteMutation as unknown as {
    resolve: (
      source: null,
      args: { input: { contact: string; method: string } },
      context: unknown,
      info: never,
    ) => Promise<{ invite: unknown; errors: string[] }>
  }
  return mutation.resolve(
    null,
    { input: { contact: "+18765550100", method: "LINK" } },
    { domainAccount: { id: ACCOUNT_ID }, sessionId },
    undefined as never,
  )
}

describe("createInvite resolver", () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockCreateInvite.mockResolvedValue({ id: "invite-1" })
  })

  // The key's id is what brings in the partner checks, so losing it here would
  // open invites by API to every account.
  it("passes on the id of the API key the request came with", async () => {
    await resolveCreate("apikey:8e8b4f60")
    expect(mockCreateInvite).toHaveBeenCalledWith(
      expect.objectContaining({ accountId: ACCOUNT_ID, apiKeyId: "8e8b4f60" }),
    )
  })

  it("hands the partner the link to send", async () => {
    const link = "https://getflash.io/invite?token=abc"
    mockCreateInvite.mockResolvedValue({
      id: "invite-1",
      createdAt: new Date(),
      expiresAt: new Date(),
      link,
    })
    const result = await resolveCreate("apikey:8e8b4f60")
    expect(result.errors).toEqual([])
    expect(result.invite).toMatchObject({ id: "invite-1", link })
  })

  it("passes no key id for a person in the app", async () => {
    await resolveCreate("fa595e7b-7c7e-485c-be06-d968be32ec64")
    expect(mockCreateInvite).toHaveBeenCalledWith(
      expect.objectContaining({ accountId: ACCOUNT_ID, apiKeyId: undefined }),
    )
  })
})
