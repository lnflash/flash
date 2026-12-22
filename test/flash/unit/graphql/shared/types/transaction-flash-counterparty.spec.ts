const mockGetFlashCounterpartyUsername = jest.fn()

jest.mock("@app", () => ({
  Wallets: {
    getFlashCounterpartyUsername: (...args: unknown[]) =>
      mockGetFlashCounterpartyUsername(...args),
  },
}))

import { GraphQLResolveInfo } from "graphql"

import Transaction from "@graphql/shared/types/object/transaction"

const field = Transaction.getFields().flashCounterpartyUsername
const resolve = (source: unknown, context: unknown) =>
  field.resolve?.(
    source as WalletTransaction,
    {},
    context as GraphQLPublicContext,
    {} as GraphQLResolveInfo,
  )

const lookup = {
  walletId: "wallet-1",
  ibexTransactionId: "trx-1",
  direction: "receive",
  createdAt: new Date("2026-11-02T00:00:00Z"),
  currencyId: 3,
}
const lightningRow = {
  settlementVia: {
    type: "lightning",
    revealedPreImage: undefined,
    flashCounterpartyLookup: lookup,
  },
}

describe("Transaction.flashCounterpartyUsername", () => {
  beforeEach(() => {
    mockGetFlashCounterpartyUsername.mockReset().mockResolvedValue("bob")
  })

  it("is a nullable Username on Transaction itself (what build 60 selects)", () => {
    expect(field.type.toString()).toBe("Username")
  })

  it("resolves through the signed-in account and this request's context", async () => {
    const context = { domainAccount: { id: "account-1" } }

    await expect(resolve(lightningRow, context)).resolves.toBe("bob")
    expect(mockGetFlashCounterpartyUsername).toHaveBeenCalledWith({
      requestKey: context,
      viewerAccountId: "account-1",
      lookup,
      waitForProvider: false,
    })
  })

  it.each([
    ["a signed-out caller", lightningRow, {}],
    ["a missing context", lightningRow, undefined],
    [
      "an intraledger row",
      { settlementVia: { type: "intraledger", counterPartyUsername: "x" } },
      { domainAccount: { id: "account-1" } },
    ],
    [
      "an on-chain row",
      { settlementVia: { type: "onchain", transactionHash: "" } },
      { domainAccount: { id: "account-1" } },
    ],
    [
      "a Lightning row without a lookup handle",
      { settlementVia: { type: "lightning", revealedPreImage: undefined } },
      { domainAccount: { id: "account-1" } },
    ],
  ])("is null for %s without looking anything up", (_label, source, context) => {
    expect(resolve(source, context)).toBeNull()
    expect(mockGetFlashCounterpartyUsername).not.toHaveBeenCalled()
  })
})
