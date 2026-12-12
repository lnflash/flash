import Ajv from "ajv"

import { configSchema, yamlConfig } from "@config"

const validate = new Ajv({ useDefaults: true }).compile(configSchema)

type LoadedLoad = {
  enabled: boolean
  rail: string
  allowedAccountIds: string[]
  minCents: number
  maxCents: number
  dailyCents: number
  dayStartUtcHour: number
  sandboxFailAmountCents: number
  reconcileIntervalMs: number
  reviewAfterMs: number
}

type LoadedGrid = { load: LoadedLoad }

// A deep copy of the config the server actually loaded, with any `grid` block
// removed: this is the shape PROD's values files have.
const configWithoutGrid = (): Record<string, unknown> => {
  const config = JSON.parse(JSON.stringify(yamlConfig)) as Record<string, unknown>
  delete config.grid
  return config
}

const loadOf = (config: Record<string, unknown>): LoadedLoad =>
  (config as { grid: LoadedGrid }).grid.load

describe("grid load config", () => {
  it("a grid with no load block gets every default", () => {
    const config = configWithoutGrid()
    config.grid = { enabled: false }
    expect(validate(config) ? null : validate.errors).toBeNull()

    const load = loadOf(config)
    expect(load.enabled).toBe(false)
    expect(load.rail).toBe("none")
    expect(load.allowedAccountIds).toEqual([])
    expect(load.minCents).toBe(100)
    expect(load.maxCents).toBe(500)
    expect(load.dailyCents).toBe(1000)
    expect(load.dayStartUtcHour).toBe(5)
    expect(load.sandboxFailAmountCents).toBe(0)
    expect(load.reconcileIntervalMs).toBe(30000)
    expect(load.reviewAfterMs).toBe(600000)
  })

  it("a full load block parses", () => {
    const config = configWithoutGrid()
    config.grid = {
      load: {
        enabled: true,
        rail: "sandbox",
        allowedAccountIds: ["acct-1"],
        minCents: 150,
        maxCents: 600,
        dailyCents: 2000,
        dayStartUtcHour: 7,
        sandboxFailAmountCents: 250,
        reconcileIntervalMs: 45000,
        reviewAfterMs: 900000,
      },
    }
    expect(validate(config) ? null : validate.errors).toBeNull()

    const load = loadOf(config)
    expect(load.enabled).toBe(true)
    expect(load.rail).toBe("sandbox")
    expect(load.allowedAccountIds).toEqual(["acct-1"])
    expect(load.minCents).toBe(150)
    expect(load.maxCents).toBe(600)
    expect(load.dailyCents).toBe(2000)
    expect(load.dayStartUtcHour).toBe(7)
    expect(load.sandboxFailAmountCents).toBe(250)
    expect(load.reconcileIntervalMs).toBe(45000)
    expect(load.reviewAfterMs).toBe(900000)
  })

  it("an unknown rail is refused", () => {
    const config = configWithoutGrid()
    config.grid = { load: { rail: "other" } }
    expect(validate(config)).toBe(false)
  })

  it("a minimum below one cent is refused", () => {
    const config = configWithoutGrid()
    config.grid = { load: { minCents: 0 } }
    expect(validate(config)).toBe(false)
  })

  it("a day start outside the clock is refused", () => {
    const config = configWithoutGrid()
    config.grid = { load: { dayStartUtcHour: 24 } }
    expect(validate(config)).toBe(false)
  })

  it("allowed account ids default empty", () => {
    const config = configWithoutGrid()
    config.grid = { load: {} }
    expect(validate(config) ? null : validate.errors).toBeNull()
    expect(loadOf(config).allowedAccountIds).toEqual([])
  })
})
