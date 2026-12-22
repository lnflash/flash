const mockFindById = jest.fn()
jest.mock("@services/mongoose", () => ({
  WalletsRepository: () => ({ findById: (id: string) => mockFindById(id) }),
}))

const mockNotifyOpsEvent = jest.fn()
jest.mock("@services/alerts/ops-events", () => ({
  notifyOpsEvent: (event: unknown) => mockNotifyOpsEvent(event),
}))

const mockRecordException = jest.fn()
jest.mock("@services/tracing", () => ({
  recordExceptionInCurrentSpan: (args: unknown) => mockRecordException(args),
}))

import { authorizeWalletSpend } from "@app/wallets/authorize-wallet-spend"
import { InvalidWalletForAccountError } from "@domain/accounts/errors"
import { CouldNotFindWalletFromIdError } from "@domain/errors"

const walletId = "11111111-1111-4111-8111-111111111111" as WalletId
const accountId = "owner" as AccountId

describe("authorizeWalletSpend", () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockFindById.mockResolvedValue({ id: walletId, accountId })
  })

  it("lets an account spend its own wallet", async () => {
    expect(await authorizeWalletSpend({ walletId, payer: { accountId } })).toBe(walletId)
    expect(mockNotifyOpsEvent).not.toHaveBeenCalled()
  })

  it("refuses and reports another account's wallet", async () => {
    const other = "someone-else" as AccountId
    const result = await authorizeWalletSpend({ walletId, payer: { accountId: other } })

    expect(result).toBeInstanceOf(InvalidWalletForAccountError)
    expect(mockRecordException).toHaveBeenCalledTimes(1)
    expect(mockNotifyOpsEvent).toHaveBeenCalledWith(
      expect.objectContaining({ accountId: other, step: "foreign-wallet-spend" }),
    )
  })

  it("refuses when the wallet cannot be read", async () => {
    mockFindById.mockResolvedValue(new CouldNotFindWalletFromIdError())

    expect(await authorizeWalletSpend({ walletId, payer: { accountId } })).toBeInstanceOf(
      CouldNotFindWalletFromIdError,
    )
  })

  it("does not look up a wallet Flash itself pays from", async () => {
    const payer = { system: "payment-splits" } as const

    expect(await authorizeWalletSpend({ walletId, payer })).toBe(walletId)
    expect(mockFindById).not.toHaveBeenCalled()
  })
})
