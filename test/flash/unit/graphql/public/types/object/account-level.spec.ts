jest.mock("@app", () => ({ Accounts: {}, Prices: {}, Wallets: {} }))
jest.mock("@app/cash-wallet-cutover", () => ({}))

import BusinessAccount from "@graphql/public/types/object/business-account"
import ConsumerAccount from "@graphql/public/types/object/consumer-account"

// `level` is non-null in the schema, and some stored accounts have none.
describe.each([
  ["ConsumerAccount", ConsumerAccount],
  ["BusinessAccount", BusinessAccount],
])("%s.level", (_name, type) => {
  const resolve = (level: number | undefined) =>
    type.getFields().level.resolve?.({ level } as never, {}, {} as never, {} as never)

  it("reads a missing level as level zero", () => {
    expect(resolve(undefined)).toBe(0)
  })

  it.each([0, 1, 2, 3])("returns a stored level %i as it is", (level) => {
    expect(resolve(level)).toBe(level)
  })
})
