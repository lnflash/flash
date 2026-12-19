jest.mock("axios", () => ({
  get: jest.fn(),
  post: jest.fn(),
  put: jest.fn(),
  isAxiosError: jest.fn((err) => Boolean(err?.isAxiosError)),
}))

jest.mock("@services/logger", () => ({
  baseLogger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}))

jest.mock("@services/tracing", () => ({
  recordExceptionInCurrentSpan: jest.fn(),
}))

jest.mock("@config", () => ({
  FrappeConfig: undefined,
}))

import axios from "axios"

import { ErpNext } from "@services/frappe/ErpNext"
import { AllowedCountryQueryError } from "@services/frappe/errors"

const mockedAxios = axios as unknown as { get: jest.Mock }

const client = new ErpNext("https://erp.example", "erp.example", {
  apiKey: "key",
  apiSecret: "secret",
})

// On 2026-12-19 a stuck ERPNext web server held every read for two minutes.
// Reads now give up after 30s and surface as the method's ordinary query error.
describe("ErpNext read deadline", () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  afterEach(() => {
    jest.useRealTimers()
  })

  it("returns the query error when ERPNext never answers a read", async () => {
    jest.useFakeTimers()
    mockedAxios.get.mockReturnValue(new Promise(() => undefined))

    const pending = client.getAllowedCountries()
    await jest.advanceTimersByTimeAsync(30_000)

    expect(await pending).toBeInstanceOf(AllowedCountryQueryError)
  })

  it("is still waiting just before the deadline", async () => {
    jest.useFakeTimers()
    mockedAxios.get.mockReturnValue(new Promise(() => undefined))

    let settled = false
    const pending = client.getAllowedCountries().then((result) => {
      settled = true
      return result
    })
    await jest.advanceTimersByTimeAsync(29_999)
    expect(settled).toBe(false)

    await jest.advanceTimersByTimeAsync(1)
    expect(await pending).toBeInstanceOf(AllowedCountryQueryError)
  })

  it("passes a prompt answer straight through", async () => {
    mockedAxios.get.mockResolvedValue({
      data: { data: [{ alpha2_code: "JM", country_name: "Jamaica", flash_allowed: 1 }] },
    })

    expect(await client.getAllowedCountries()).toEqual([
      { alpha2_code: "JM", country_name: "Jamaica", flash_allowed: 1 },
    ])
  })
})
