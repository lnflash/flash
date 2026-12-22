// Drift guard for the wallet-id middleware's money-mutation set, against the
// REAL public schema (no @graphql/public mock, unlike wallet-id.spec.ts). A
// renamed mutation would silently stop earning strikes; a new send mutation
// left out of the set would never earn one.

jest.mock("@app/accounts/record-abuse-strike", () => ({
  AbuseStrikeReasons: {
    foreignWalletSend: "foreign-wallet-send",
    forgedId: "forged-id",
  },
  recordAbuseStrike: jest.fn(),
}))

import { mutationFields } from "@graphql/public/mutations"
import { disconnectAll } from "@services/redis"
import { MoneyMovingWalletMutations } from "@servers/middlewares/wallet-id"

// Importing the real schema opens the Redis clients; close them so jest exits.
afterAll(() => {
  disconnectAll()
})

const walletLevelKeys = Object.keys(mutationFields.authed.atWalletLevel)

describe("MoneyMovingWalletMutations", () => {
  it.each([...MoneyMovingWalletMutations])(
    "%s is a wallet-level mutation in the real schema",
    (field) => {
      expect(walletLevelKeys).toContain(field)
    },
  )

  it("covers every wallet-level PaymentSend mutation and both cash-out steps", () => {
    const required = [
      ...walletLevelKeys.filter((key) => key.includes("PaymentSend")),
      "requestCashout",
      "initiateCashout",
    ]
    expect(required.length).toBeGreaterThan(2)

    const missing = required.filter((key) => !MoneyMovingWalletMutations.has(key))
    expect(missing).toEqual([])
  })
})
