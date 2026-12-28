const mockFindOne = jest.fn()
jest.mock("@services/mongoose/models/invite", () => {
  const actual = jest.requireActual("@services/mongoose/models/invite")
  return {
    InviteMethod: actual.InviteMethod,
    InviteStatus: actual.InviteStatus,
    InviteRepository: { findOne: (...args: unknown[]) => mockFindOne(...args) },
  }
})

const mockAccountFindById = jest.fn()
jest.mock("@services/mongoose", () => ({
  AccountsRepository: () => ({ findById: mockAccountFindById }),
}))

const mockPresentation = jest.fn()
jest.mock("@app/cash-wallet-cutover", () => ({
  resolveCashWalletPresentationForAccount: (args: unknown) => mockPresentation(args),
}))

jest.mock("@services/logger", () => ({
  baseLogger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}))

import { DEFAULT_CASH_WALLET_CLIENT_CAPABILITIES } from "@app/cash-wallet-cutover/client-capability"
import { getApiInvite } from "@app/invite/get-api-invite"
import { AccountStatus } from "@domain/accounts"
import { CouldNotFindError, UnknownRepositoryError } from "@domain/errors"
import { InviteStatus } from "@domain/invite"

const PARTNER = "507f1f77bcf86cd799439011" as AccountId
const INVITEE = "507f1f77bcf86cd799439022"
const INVITE_ID = "507f1f77bcf86cd799439033"
const WALLET_ID = "8b9d5c1e-1f0a-4f0e-9d0e-5a1b2c3d4e5f"

const hourMs = 60 * 60 * 1000

const invite = (overrides: Record<string, unknown> = {}) => ({
  _id: { toString: () => INVITE_ID },
  contact: "+18765550100",
  method: "WHATSAPP",
  status: InviteStatus.SENT,
  createdAt: new Date(),
  expiresAt: new Date(Date.now() + hourMs),
  ...overrides,
})
const accepted = (overrides: Record<string, unknown> = {}) =>
  invite({
    status: InviteStatus.ACCEPTED,
    redeemedById: { toString: () => INVITEE },
    ...overrides,
  })

const get = (inviteId = INVITE_ID) =>
  getApiInvite({
    inviterId: PARTNER,
    inviteId,
    client: DEFAULT_CASH_WALLET_CLIENT_CAPABILITIES,
  })

describe("getApiInvite", () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockAccountFindById.mockResolvedValue({
      id: INVITEE,
      username: "bob",
      level: 1,
      status: AccountStatus.Active,
    })
    mockPresentation.mockResolvedValue({ defaultWalletId: WALLET_ID })
  })

  it("only looks among the invites this account sent with an API key", async () => {
    mockFindOne.mockResolvedValue(null)
    expect(await get()).toBeInstanceOf(CouldNotFindError)
    expect(mockFindOne).toHaveBeenCalledWith({
      _id: INVITE_ID,
      inviterId: PARTNER,
      apiKeyId: { $exists: true },
    })
  })

  it("answers a malformed id like an unknown one", async () => {
    expect(await get("not-an-id")).toBeInstanceOf(CouldNotFindError)
    expect(mockFindOne).not.toHaveBeenCalled()
  })

  it("gives no wallet, and reads no account, before the invite is accepted", async () => {
    mockFindOne.mockResolvedValue(invite())
    expect(await get()).toMatchObject({ status: InviteStatus.SENT, walletId: undefined })
    expect(mockAccountFindById).not.toHaveBeenCalled()
  })

  it("gives the wallet once accepted, and nothing else about the person", async () => {
    mockFindOne.mockResolvedValue(accepted())
    const result = await get()

    expect(result).toMatchObject({
      status: InviteStatus.ACCEPTED,
      walletId: WALLET_ID,
    })
    expect(Object.keys(result).sort()).toEqual([
      "contact",
      "createdAt",
      "expiresAt",
      "id",
      "method",
      "status",
      "walletId",
    ])
    expect(mockAccountFindById).toHaveBeenCalledWith(INVITEE)
  })

  it("says EXPIRED for an invite that ran out, though it is stored as SENT", async () => {
    mockFindOne.mockResolvedValue(invite({ expiresAt: new Date(Date.now() - hourMs) }))
    expect(await get()).toMatchObject({ status: InviteStatus.EXPIRED })
  })

  it("keeps saying ACCEPTED after the expiry date", async () => {
    mockFindOne.mockResolvedValue(accepted({ expiresAt: new Date(Date.now() - hourMs) }))
    expect(await get()).toMatchObject({
      status: InviteStatus.ACCEPTED,
      walletId: WALLET_ID,
    })
  })

  it.each([AccountStatus.Locked, AccountStatus.Closed])(
    "gives no wallet for a %s account",
    async (status) => {
      mockFindOne.mockResolvedValue(accepted())
      mockAccountFindById.mockResolvedValue({ id: INVITEE, level: 1, status })
      expect(await get()).toMatchObject({
        status: InviteStatus.ACCEPTED,
        walletId: undefined,
      })
      expect(mockPresentation).not.toHaveBeenCalled()
    },
  )

  it("still answers with the status when the wallet can't be read", async () => {
    mockFindOne.mockResolvedValue(accepted())
    mockPresentation.mockResolvedValue(new UnknownRepositoryError("down"))
    expect(await get()).toMatchObject({
      status: InviteStatus.ACCEPTED,
      walletId: undefined,
    })
  })

  it("returns an error when the invite can't be read", async () => {
    mockFindOne.mockRejectedValue(new Error("mongo down"))
    expect(await get()).toBeInstanceOf(UnknownRepositoryError)
  })
})
