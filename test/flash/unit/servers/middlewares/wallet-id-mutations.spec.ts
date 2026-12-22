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

import { getNamedType, isInputObjectType } from "graphql"

import { mutationFields, MutationType } from "@graphql/public/mutations"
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

  // A new mutation that takes a wallet has to be put in one list or the other.
  it("every signed-in mutation that names a wallet is checked and classified", () => {
    const movesNoMoneyOut = [
      "lnInvoiceFeeProbe",
      "lnUsdInvoiceFeeProbe",
      "lnNoAmountInvoiceFeeProbe",
      "lnNoAmountUsdInvoiceFeeProbe",
      "lnInvoiceCreate",
      "lnUsdInvoiceCreate",
      "lnNoAmountInvoiceCreate",
      "onChainAddressCreate",
      "onChainAddressCurrent",
      "walletSplitsSet",
      "walletSplitDelete",
    ]
    // Changes which of the caller's wallets receives; the app layer looks the
    // id up among the caller's own.
    const checkedInTheApp = ["accountUpdateDefaultWalletId"]

    const fields = MutationType.getFields()
    const naming = Object.keys(mutationFields.authed.atAccountLevel)
      .concat(walletLevelKeys)
      .filter((key) =>
        fields[key].args.some((arg) => {
          const type = getNamedType(arg.type)
          const names = isInputObjectType(type)
            ? Object.keys(type.getFields())
            : [arg.name]
          return names.includes("walletId")
        }),
      )

    expect(naming.sort()).toEqual(
      [...MoneyMovingWalletMutations, ...movesNoMoneyOut, ...checkedInTheApp].sort(),
    )
  })
})
