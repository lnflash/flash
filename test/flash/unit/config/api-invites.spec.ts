import Ajv from "ajv"

import { getApiInviteDailyLimit } from "@config"

import { configSchema } from "../../../../src/config/schema"

const PARTNER = "507f1f77bcf86cd799439011"
const OTHER = "507f1f77bcf86cd799439022"

const config = (apiInvites?: YamlSchema["apiInvites"]) =>
  ({ apiInvites }) as unknown as YamlSchema

describe("getApiInviteDailyLimit", () => {
  it("returns an approved partner's own limit", () => {
    const approved = config({ partners: [{ accountId: PARTNER, dailyLimit: 25 }] })
    expect(getApiInviteDailyLimit(PARTNER as AccountId, approved)).toBe(25)
  })

  it("approves nobody else, and nobody at all by default", () => {
    const approved = config({ partners: [{ accountId: PARTNER, dailyLimit: 25 }] })
    expect(getApiInviteDailyLimit(OTHER as AccountId, approved)).toBeUndefined()
    expect(getApiInviteDailyLimit(PARTNER as AccountId, config())).toBeUndefined()
    expect(
      getApiInviteDailyLimit(PARTNER as AccountId, config({ partners: [] })),
    ).toBeUndefined()
    // the yaml this repository ships
    expect(getApiInviteDailyLimit(PARTNER as AccountId)).toBeUndefined()
  })
})

describe("apiInvites in the config schema", () => {
  const validate = new Ajv({ useDefaults: true, strict: false }).compile({
    type: "object",
    properties: { apiInvites: configSchema.properties.apiInvites },
  })

  it("fills in an empty list when the yaml leaves it out", () => {
    const yaml: Record<string, unknown> = {}
    expect(validate(yaml)).toBe(true)
    expect(yaml).toEqual({ apiInvites: { partners: [] } })
  })

  it("accepts an account id with a daily limit", () => {
    expect(
      validate({ apiInvites: { partners: [{ accountId: PARTNER, dailyLimit: 1000 }] } }),
    ).toBe(true)
  })

  it.each([
    ["a username in place of the id", { accountId: "acme", dailyLimit: 10 }],
    ["no limit", { accountId: PARTNER }],
    ["a limit of zero", { accountId: PARTNER, dailyLimit: 0 }],
    ["a limit above 1000", { accountId: PARTNER, dailyLimit: 1001 }],
    ["an unknown setting", { accountId: PARTNER, dailyLimit: 10, unlimited: true }],
  ])("refuses %s", (_name, partner) => {
    expect(validate({ apiInvites: { partners: [partner] } })).toBe(false)
  })
})
