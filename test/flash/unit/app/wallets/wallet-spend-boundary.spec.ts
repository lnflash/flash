// `authorizeWalletSpend` is only a guarantee while nothing else makes a
// SpendableWalletId and nothing else talks to IBEX's payment calls. The compiler
// cannot see a cast, so this reads the source.

import fs from "fs"
import path from "path"

const root = path.resolve(__dirname, "../../../../../src")

const sources = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) return sources(full)
    return entry.name.endsWith(".ts") ? [full] : []
  })

const filesMatching = (pattern: RegExp) =>
  sources(root)
    .filter((file) => pattern.test(fs.readFileSync(file, "utf8")))
    .map((file) => path.relative(root, file))

describe("wallet spend boundary", () => {
  it("only authorizeWalletSpend makes a SpendableWalletId", () => {
    expect(filesMatching(/(\bas|<)\s*SpendableWalletId\b(?!\s*\|)/)).toEqual([
      "app/wallets/authorize-wallet-spend.ts",
    ])
  })

  // Covers every SDK payment call, `payToLnurl` included.
  it("only the IBEX client holds the SDK", () => {
    expect(filesMatching(/new IbexClient\(/)).toEqual(["services/ibex/client.ts"])
  })

  it("only the IBEX client reaches the provider's payment calls", () => {
    expect(filesMatching(/\.(payInvoiceV2|sendToAddressV2)\(|\/crypto\/send`/)).toEqual([
      "services/ibex/client.ts",
    ])
  })
})
