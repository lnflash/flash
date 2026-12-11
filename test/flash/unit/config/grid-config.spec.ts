import Ajv from "ajv"

import { configSchema, GridConfig, yamlConfig } from "@config"

const AGREEMENT_TYPES = [
  "LIGHTSPARK_END_USER_TERMS",
  "LIGHTSPARK_E_SIGN_CONSENT",
  "LIGHTSPARK_PRIVACY_POLICY",
]

const validate = new Ajv({ useDefaults: true }).compile(configSchema)

type LoadedGrid = {
  enabled: boolean
  sandboxTools: boolean
  timeoutMs: number
  fallbackEmailDomain: string
  agreementTypes: string[]
  testIdentity: { state: string }
  webhook: { publicKey: string }
}

// A deep copy of the config the server actually loaded, with any `grid` block
// removed: this is the shape PROD's values files have.
const configWithoutGrid = (): Record<string, unknown> => {
  const config = JSON.parse(JSON.stringify(yamlConfig)) as Record<string, unknown>
  delete config.grid
  return config
}

describe("grid config", () => {
  it("a config with no grid section gets every default", () => {
    const config = configWithoutGrid()
    expect(validate(config) ? null : validate.errors).toBeNull()

    const grid = (config as { grid: LoadedGrid }).grid
    expect(grid.enabled).toBe(false)
    expect(grid.sandboxTools).toBe(false)
    expect(grid.timeoutMs).toBe(10000)
    expect(grid.testIdentity.state).toBe("FL")
    expect(grid.webhook.publicKey).toBe("")
    expect(grid.fallbackEmailDomain).toBe("getflash.io")
    expect(grid.agreementTypes).toEqual(AGREEMENT_TYPES)
  })

  it("a backend key is refused", () => {
    const config = configWithoutGrid()
    config.grid = { backend: "standin" }
    expect(validate(config)).toBe(false)
  })

  it("an unknown key is refused", () => {
    const config = configWithoutGrid()
    config.grid = { foo: 1 }
    expect(validate(config)).toBe(false)
  })

  it("GridConfig is exported and switched off", () => {
    expect(GridConfig.enabled).toBe(false)
  })
})
