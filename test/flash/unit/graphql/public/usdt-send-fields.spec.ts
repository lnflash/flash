import {
  PUBLIC_USDT_SEND_STATUSES,
  UsdtSendError,
  UsdtSendService,
} from "@app/usdt-send/send"
import { usdtSendFields } from "@graphql/public/usdt-send/fields"
import {
  resolveUsdtSendMode,
  usdtSendFor,
  usdtSendLiveWorkerFor,
} from "@services/usdt-send"

jest.mock("@services/usdt-send/store", () => ({
  mongoUsdtSendStore: () => ({}),
  mongoLiveUsdtSendStore: () => ({}),
  simulatedDebitedMicro: async () => 0n,
}))
jest.mock("@services/ibex/client", () => ({ __esModule: true, default: {} }))
jest.mock("@services/mongoose/wallets", () => ({
  WalletsRepository: () => ({
    listByAccountId: async () => [{ id: "usdt-w", currency: "USDT", type: "checking" }],
  }),
}))
jest.mock("@services/rate-limit", () => ({ consumeLimiter: jest.fn(async () => true) }))

const call = (field: { resolve?: unknown }, args: unknown, ctx: unknown) =>
  (field.resolve as (s: unknown, a: unknown, c: unknown, i: unknown) => Promise<unknown>)(
    undefined,
    args,
    ctx,
    {},
  )
const signedIn = { domainAccount: { id: "acct-1" } }

describe("mode resolution", () => {
  it("is off by default and for unknown values", () => {
    expect(resolveUsdtSendMode({}).mode).toBe("off")
    expect(resolveUsdtSendMode({ USDT_SEND_MODE: "yes" }).mode).toBe("off")
  })

  it("simulates only for listed accounts and never on mainnet", () => {
    expect(
      resolveUsdtSendMode({ USDT_SEND_MODE: "simulated", NETWORK: "signet" }).mode,
    ).toBe("off")
    const on = resolveUsdtSendMode({
      USDT_SEND_MODE: "simulated",
      USDT_SEND_SIMULATION_ACCOUNTS: " a , b ",
      NETWORK: "signet",
    })
    expect(on.mode).toBe("simulated")
    expect([...on.simulationAccounts]).toEqual(["a", "b"])
    expect(
      resolveUsdtSendMode({
        USDT_SEND_MODE: "simulated",
        USDT_SEND_SIMULATION_ACCOUNTS: "a",
        NETWORK: "mainnet",
      }).mode,
    ).toBe("off")
  })

  it.each([undefined, "MAINNET", "production", ""])(
    "refuses simulation on an unrecognized network %p",
    (NETWORK) => {
      expect(
        resolveUsdtSendMode({
          USDT_SEND_MODE: "simulated",
          USDT_SEND_SIMULATION_ACCOUNTS: "acct-1",
          NETWORK,
        }).mode,
      ).toBe("off")
    },
  )

  it("gives unlisted accounts no simulation and live accounts the fail-closed adapter", async () => {
    const env = {
      USDT_SEND_MODE: "simulated",
      USDT_SEND_SIMULATION_ACCOUNTS: "acct-1",
      NETWORK: "signet",
    }
    expect((await usdtSendFor("acct-1", env).capability("acct-1")).mode).toBe("SIMULATED")
    expect(await usdtSendFor("acct-2", env).capability("acct-2")).toMatchObject({
      mode: "UNAVAILABLE",
      unavailableReason: "DISABLED",
    })
    expect(
      await usdtSendFor("acct-1", { USDT_SEND_MODE: "live" }).capability("acct-1"),
    ).toMatchObject({
      mode: "UNAVAILABLE",
      unavailableReason: "PROVIDER_CONTRACT_UNVERIFIED",
    })
  })
})

describe("GraphQL fields", () => {
  const svc = (o: Partial<UsdtSendService>) => o as UsdtSendService

  it("answers with typed, user-safe errors and never internal detail", async () => {
    const fields = usdtSendFields(() =>
      svc({
        createQuote: async () => {
          throw new Error("mongo at 10.0.0.3 refused")
        },
        submit: async () => {
          throw new UsdtSendError("QUOTE_EXPIRED")
        },
      }),
    )
    expect(
      await call(
        fields.quoteCreate,
        { input: { walletId: "w", address: "0x", amount: "1" } },
        signedIn,
      ),
    ).toEqual({
      quote: null,
      errors: [
        {
          code: "TEMPORARILY_UNAVAILABLE",
          message: "USDT Send is temporarily unavailable.",
        },
      ],
    })
    expect(
      await call(
        fields.submit,
        { input: { quoteId: "q", idempotencyKey: "k" } },
        signedIn,
      ),
    ).toMatchObject({ send: null, errors: [{ code: "QUOTE_EXPIRED" }] })
  })

  it("does not claim a submit failed when recording the provider acknowledgement throws", async () => {
    const fields = usdtSendFields(() =>
      svc({
        submit: async () => {
          throw new Error("database write acknowledgement timed out")
        },
      }),
    )
    expect(
      await call(
        fields.submit,
        { input: { quoteId: "q", idempotencyKey: "key" } },
        signedIn,
      ),
    ).toEqual({
      send: null,
      errors: [
        {
          code: "TEMPORARILY_UNAVAILABLE",
          message: "USDT Send is temporarily unavailable.",
        },
      ],
    })
  })

  it("passes only the signed-in account to the service", async () => {
    const submit = jest.fn(async () => {
      throw new UsdtSendError("NOT_FOUND")
    })
    const serviceFor = jest.fn(() => svc({ submit }))
    const fields = usdtSendFields(serviceFor)
    await call(fields.submit, { input: { quoteId: "q", idempotencyKey: "k" } }, signedIn)
    expect(serviceFor).toHaveBeenCalledWith("acct-1")
    expect(submit).toHaveBeenCalledWith("acct-1", { quoteId: "q", idempotencyKey: "k" })
    expect(
      await call(fields.submit, { input: { quoteId: "q", idempotencyKey: "k" } }, {}),
    ).toMatchObject({ errors: [{ code: "UNAVAILABLE" }] })
  })

  it("rejects an invalid wallet id scalar as not the caller's wallet", async () => {
    const createQuote = jest.fn()
    const fields = usdtSendFields(() => svc({ createQuote }))
    expect(
      await call(
        fields.quoteCreate,
        { input: { walletId: new Error("bad"), address: "0x", amount: "1" } },
        signedIn,
      ),
    ).toMatchObject({ errors: [{ code: "NOT_YOUR_WALLET" }] })
    expect(createQuote).not.toHaveBeenCalled()
  })

  it("serializes every public status, REFUNDED included, through the enum type", () => {
    const fields = usdtSendFields(() => svc({}))
    const payload = fields.send.type as unknown as {
      getFields(): Record<
        string,
        { type: { getFields(): Record<string, { type: unknown }> } }
      >
    }
    const statusType = (
      payload.getFields().send.type.getFields().status.type as {
        ofType: { serialize(v: unknown): unknown; getValues(): { name: string }[] }
      }
    ).ofType
    expect(
      statusType
        .getValues()
        .map((v) => v.name)
        .sort(),
    ).toEqual([...PUBLIC_USDT_SEND_STATUSES].sort())
    for (const status of PUBLIC_USDT_SEND_STATUSES)
      expect(statusType.serialize(status)).toBe(status)
    expect(() => statusType.serialize("REFUNDING")).toThrow()
  })

  it("returns a REFUNDED live send as REFUNDED with the reason kept", async () => {
    const at = new Date("2026-12-02T12:00:00Z")
    const fields = usdtSendFields(() =>
      svc({
        get: async () => ({
          id: "s1",
          accountId: "acct-1",
          walletId: "w",
          simulated: false,
          quoteId: "q1",
          idempotencyKey: "k",
          address: "0x" + "1".repeat(40),
          amountMicro: "1000000",
          feeMicro: "420000",
          totalMicro: "1420000",
          status: "REFUNDED",
          failureReason: "PROVIDER_FAILED",
          createdAt: at,
          updatedAt: at,
        }),
      }),
    )
    expect(await call(fields.send, { id: "s1" }, signedIn)).toMatchObject({
      errors: [],
      send: { status: "REFUNDED", failureReason: "PROVIDER_FAILED", total: "1.42" },
    })
  })
})

describe("live TEST pilot runtime gate", () => {
  const pilotEnv = {
    USDT_SEND_MODE: "test-pilot",
    USDT_SEND_LIVE_ENVIRONMENT: "test",
    NETWORK: "mainnet",
    USDT_SEND_LIVE_STAGE: "quote-only",
    USDT_SEND_LIVE_ACCOUNTS: "acct-1",
    USDT_SEND_LIVE_WALLETS: "usdt-w",
    USDT_SEND_LIVE_DESTINATIONS: "0x5aaeb6053f3e94c9b9a09f33669435e7ef1beaed",
    USDT_SEND_LIVE_MARGIN: "0.25",
    USDT_SEND_LIVE_MAX_TOTAL: "25",
    USDT_SEND_LIVE_DAILY_MAX: "60",
  }

  it("opens read-only quoting on the IBEX sandbox with NETWORK=mainnet", async () => {
    const svcFor = usdtSendFor("acct-1", pilotEnv, { ibexEnvironment: "sandbox" })
    expect(Object.keys(svcFor).sort()).toEqual(
      ["capability", "createQuote", "get", "getByQuote", "list", "submit"].sort(),
    )
    expect(await svcFor.capability("acct-1")).toMatchObject({
      mode: "LIVE",
      walletId: "usdt-w",
      unavailableReason: "QUOTE_ONLY",
    })
  })

  it("stays off on the production IBEX environment, whatever the env says", async () => {
    for (const ibexEnvironment of ["production", undefined])
      expect(
        await usdtSendFor("acct-1", pilotEnv, { ibexEnvironment }).capability("acct-1"),
      ).toMatchObject({ mode: "UNAVAILABLE", unavailableReason: "DISABLED" })
  })

  it("leaves normal production modes unchanged", async () => {
    expect(await usdtSendFor("acct-1", {}).capability("acct-1")).toMatchObject({
      mode: "UNAVAILABLE",
      unavailableReason: "DISABLED",
    })
  })

  describe("the advance worker only exists where money can move", () => {
    const funded = {
      ...pilotEnv,
      USDT_SEND_LIVE_STAGE: "funded",
      USDT_SEND_CLEARING_ACCOUNT_ID: "clearing-1",
      USDT_SEND_LIVE_CLEARING_FLOAT_MIN: "5",
    }
    it.each([
      ["off by default", {}, "sandbox", "off"],
      ["other modes", { USDT_SEND_MODE: "live" }, "sandbox", "off"],
      ["production IBEX", funded, "production", "off"],
      ["quote-only", pilotEnv, "sandbox", "quote_only"],
      // E1, E3–E7 and the executive approval are closed in code.
      ["funded with closed code gates", funded, "sandbox", "funded_locked"],
      [
        "funded and killed",
        { ...funded, USDT_SEND_LIVE_KILL: "1" },
        "sandbox",
        "funded_locked",
      ],
    ])("%s: no worker", (_name, env, ibexEnvironment, reason) => {
      expect(usdtSendLiveWorkerFor(env, { ibexEnvironment })).toEqual({
        ok: false,
        reason,
      })
    })
  })
})
