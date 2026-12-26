import Ajv from "ajv"

import { configSchema, isNostrAccountsEndpointEnabled, yamlConfig } from "@config"

// The switch for POST /nostr/accounts on the trigger port. Every pod reads the
// same yaml, so the key has to be optional, and off wherever it is not set.
describe("nostrAccountsEndpoint", () => {
  const validate = () =>
    new Ajv({ useDefaults: true }).compile({
      type: "object",
      properties: {
        nostrAccountsEndpoint: configSchema.properties.nostrAccountsEndpoint,
      },
      additionalProperties: false,
    })

  it("is not a required key", () => {
    expect(configSchema.required).not.toContain("nostrAccountsEndpoint")
    expect(configSchema.properties.nostrAccountsEndpoint).not.toHaveProperty("required")
  })

  it("is off in a yaml that does not have the key", () => {
    const config: Record<string, unknown> = {}

    expect(validate()(config)).toBe(true)
    expect(config.nostrAccountsEndpoint).toStrictEqual({ enabled: false })
  })

  it("is off in a yaml that has the key without a value", () => {
    const config: Record<string, unknown> = { nostrAccountsEndpoint: {} }

    expect(validate()(config)).toBe(true)
    expect(config.nostrAccountsEndpoint).toStrictEqual({ enabled: false })
  })

  it.each([true, false])("accepts enabled: %p", (enabled) => {
    const config = { nostrAccountsEndpoint: { enabled } }

    expect(validate()(config)).toBe(true)
    expect(config.nostrAccountsEndpoint.enabled).toBe(enabled)
  })

  it("is off in the configuration as it ships", () => {
    expect(yamlConfig.nostrAccountsEndpoint).toStrictEqual({ enabled: false })
    expect(isNostrAccountsEndpointEnabled()).toBe(false)
  })

  it("is on only for enabled: true", () => {
    const withSwitch = (nostrAccountsEndpoint: unknown) =>
      ({ ...yamlConfig, nostrAccountsEndpoint }) as YamlSchema

    expect(isNostrAccountsEndpointEnabled(withSwitch({ enabled: true }))).toBe(true)

    expect(isNostrAccountsEndpointEnabled(withSwitch({ enabled: false }))).toBe(false)
    expect(isNostrAccountsEndpointEnabled(withSwitch({}))).toBe(false)
    expect(isNostrAccountsEndpointEnabled(withSwitch(undefined))).toBe(false)
    expect(isNostrAccountsEndpointEnabled(withSwitch({ enabled: "true" }))).toBe(false)
    expect(isNostrAccountsEndpointEnabled(withSwitch({ enabled: 1 }))).toBe(false)
  })
})
