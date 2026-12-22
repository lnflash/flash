const mockGetBalanceForWallet = jest.fn()

jest.mock("@app", () => ({
  Wallets: {
    getBalanceForWallet: (...args: unknown[]) => mockGetBalanceForWallet(...args),
  },
}))

import { GraphQLResolveInfo } from "graphql"

import { WalletCurrency } from "@domain/shared"
import { getRequestBalanceForWallet } from "@graphql/shared/types/object/request-balance"

const info = (operation: string) => ({ operation: { operation } }) as GraphQLResolveInfo
const usdt = { walletId: "wallet-1" as WalletId, currency: WalletCurrency.Usdt }

describe("getRequestBalanceForWallet", () => {
  beforeEach(() => {
    mockGetBalanceForWallet.mockReset().mockImplementation(async () => ({}))
  })

  it("reads a wallet once per query, and again for the next one", async () => {
    const ctx = {}
    const [a, b] = await Promise.all([
      getRequestBalanceForWallet({ ctx, info: info("query"), ...usdt }),
      getRequestBalanceForWallet({ ctx, info: info("query"), ...usdt }),
    ])
    expect(a).toBe(b)
    expect(mockGetBalanceForWallet).toHaveBeenCalledTimes(1)

    await getRequestBalanceForWallet({ ctx: {}, info: info("query"), ...usdt })
    expect(mockGetBalanceForWallet).toHaveBeenCalledTimes(2)
  })

  it("keeps wallets apart", async () => {
    const ctx = {}
    await getRequestBalanceForWallet({ ctx, info: info("query"), ...usdt })
    await getRequestBalanceForWallet({
      ctx,
      info: info("query"),
      ...usdt,
      walletId: "wallet-2" as WalletId,
    })
    expect(mockGetBalanceForWallet).toHaveBeenCalledTimes(2)
  })

  it.each(["mutation", "subscription"])(
    "always reads live in a %s",
    async (operation) => {
      const ctx = {}
      await getRequestBalanceForWallet({ ctx, info: info(operation), ...usdt })
      await getRequestBalanceForWallet({ ctx, info: info(operation), ...usdt })
      expect(mockGetBalanceForWallet).toHaveBeenCalledTimes(2)
    },
  )
})
