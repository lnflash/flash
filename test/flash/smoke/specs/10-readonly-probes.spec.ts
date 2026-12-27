import { createClient } from "graphql-ws"
import WebSocket from "ws"

import { gql, gqlOk, login } from "../client"
import { SMOKE, describeDeployed } from "../config"

type GqlError = { message: string; code?: string; extensions?: { code?: string } }

// Errors that mean the server (or the router's hop to it) broke, as opposed to
// a business answer such as "feature disabled" or "not found".
const SERVER_FAULT_CODES = [
  "INTERNAL_SERVER_ERROR",
  "UNKNOWN_CLIENT_ERROR",
  "UNEXPECTED_CLIENT_ERROR",
  "SUBREQUEST_HTTP_ERROR",
  "SUBREQUEST_MALFORMED_RESPONSE",
  "GRAPHQL_VALIDATION_FAILED",
  "GRAPHQL_PARSE_FAILED",
]
// Several resolvers throw a mapped { message, code } object rather than an
// Error. graphql-js reports that as `Unexpected error value: { ..., code:
// "X" }` and Apollo stamps it INTERNAL_SERVER_ERROR, so the business code has
// to be read back out of the message before judging the error.
const effectiveCode = (e: GqlError): string => {
  const wrapped = e.message.match(/^Unexpected error value: .*\bcode: "?([A-Z_]+)/s)
  return wrapped?.[1] ?? e.extensions?.code ?? e.code ?? ""
}
const serverFaults = (errors: GqlError[] | undefined): GqlError[] =>
  (errors ?? []).filter(
    (e) =>
      SERVER_FAULT_CODES.includes(effectiveCode(e)) ||
      e.message.startsWith("Error processing GraphQL request"),
  )

// API-READ: executes the read-only queries the apps cannot work without and
// checks the answers make sense. Queries only: safe against production.
describeDeployed("API read-only probes", () => {
  describe("without an account", () => {
    it("API-READ-01: globals returns the instance configuration the app boots from", async () => {
      const { globals } = await gqlOk<{
        globals: {
          network: string
          lightningAddressDomain: string
          lightningAddressDomainAliases: string[]
          supportedCountries: Array<{ id: string }>
          feesInformation: { deposit: { minBankFee: string } }
        }
      }>(
        `query smokeGlobalsFull {
          globals {
            network
            lightningAddressDomain
            lightningAddressDomainAliases
            nodesIds
            topupEnabled
            cashoutEnabled
            bridgeEnabled
            buildInformation { commitHash helmRevision }
            supportedCountries { id supportedAuthChannels }
            feesInformation { deposit { minBankFee minBankFeeThreshold ratio } }
          }
        }`,
      )
      expect(globals.network).toBeTruthy()
      expect(globals.lightningAddressDomain).toContain(".")
      // "pay.domain.com" is the code default, i.e. the environment never set
      // its lightning address domain. Neither app reads this field (they
      // carry their own), so it is reported rather than failed.
      if (/(^|\.)domain\.com$/.test(globals.lightningAddressDomain)) {
        // eslint-disable-next-line no-console
        console.warn(
          `WARNING lightningAddressDomain is the unconfigured default (${globals.lightningAddressDomain})`,
        )
      }
      expect(globals.supportedCountries.length).toBeGreaterThan(0)
      expect(globals.feesInformation.deposit.minBankFee).toBeTruthy()
    })

    it("API-READ-02: mobileVersions returns build numbers for both platforms", async () => {
      const { mobileVersions } = await gqlOk<{
        mobileVersions: Array<{
          platform: string
          currentSupported: number
          minSupported: number
        }>
      }>(`query smokeMobileVersions {
        mobileVersions { platform currentSupported minSupported }
      }`)
      expect(mobileVersions.map((v) => v.platform).sort()).toEqual(["android", "ios"])
      for (const v of mobileVersions) {
        expect(v.minSupported).toBeGreaterThan(0)
        // A minimum above the current build would lock every user out.
        expect(v.currentSupported).toBeGreaterThanOrEqual(v.minSupported)
      }
    })

    it("API-READ-03: currencyList includes USD and JMD", async () => {
      const { currencyList } = await gqlOk<{
        currencyList: Array<{ id: string; symbol: string; fractionDigits: number }>
      }>(`query smokeCurrencyList {
        currencyList { id flag name symbol fractionDigits }
      }`)
      const ids = currencyList.map((c) => c.id)
      expect(ids).toEqual(expect.arrayContaining(["USD", "JMD"]))
    })

    it.each(["USD", "JMD"])(
      "API-READ-04: realtimePrice in %s is positive and fresh",
      async (currency) => {
        const { realtimePrice } = await gqlOk<{
          realtimePrice: {
            timestamp: number
            denominatorCurrency: string
            btcSatPrice: { base: number; offset: number }
            usdCentPrice: { base: number; offset: number }
          }
        }>(
          `query smokeRealtimePrice($currency: DisplayCurrency!) {
            realtimePrice(currency: $currency) {
              timestamp
              denominatorCurrency
              btcSatPrice { base offset }
              usdCentPrice { base offset }
            }
          }`,
          { currency },
        )
        expect(realtimePrice.denominatorCurrency).toBe(currency)
        expect(realtimePrice.btcSatPrice.base).toBeGreaterThan(0)
        expect(realtimePrice.usdCentPrice.base).toBeGreaterThan(0)
        // A price feed that stopped updating keeps answering with its last
        // value; an hour is far beyond any normal refresh gap.
        const ageSeconds = Date.now() / 1000 - realtimePrice.timestamp
        expect(ageSeconds).toBeLessThan(3600)
      },
    )

    it("API-READ-05: btcPriceList returns a day of price history", async () => {
      const { btcPriceList } = await gqlOk<{
        btcPriceList: Array<{ timestamp: number; price: { base: number } }>
      }>(`query smokeBtcPriceList {
        btcPriceList(range: ONE_DAY) { timestamp price { base offset currencyUnit } }
      }`)
      expect(btcPriceList.length).toBeGreaterThan(0)
      expect(btcPriceList[btcPriceList.length - 1].price.base).toBeGreaterThan(0)
    })

    it("API-READ-06: businessMapMarkers returns well-formed markers", async () => {
      const { businessMapMarkers } = await gqlOk<{
        businessMapMarkers: Array<{
          mapInfo: { coordinates: { latitude: number; longitude: number } }
        }>
      }>(`query smokeMapMarkers {
        businessMapMarkers {
          username
          mapInfo { title coordinates { latitude longitude } }
        }
      }`)
      for (const marker of businessMapMarkers) {
        expect(Math.abs(marker.mapInfo.coordinates.latitude)).toBeLessThanOrEqual(90)
        expect(Math.abs(marker.mapInfo.coordinates.longitude)).toBeLessThanOrEqual(180)
      }
    })

    it("API-READ-07: usernameAvailable answers for an unused name (database read)", async () => {
      const { usernameAvailable } = await gqlOk<{ usernameAvailable: boolean }>(
        `query smokeUsernameAvailable($username: Username!) {
          usernameAvailable(username: $username)
        }`,
        { username: "smoke_no_such_user_xyz" },
      )
      expect(usernameAvailable).toBe(true)
    })

    it("API-READ-08: recipient lookup rejects an unknown username cleanly", async () => {
      // The lookup the POS and send-by-username start from. An unknown name
      // must come back as a business error, not as a server fault.
      const res = await gql<{ accountDefaultWallet: { id: string } | null }>(
        `query smokeUnknownRecipient($username: Username!) {
          accountDefaultWallet(username: $username) { id walletCurrency }
        }`,
        { username: "smoke_no_such_user_xyz" },
      )
      expect(res.data?.accountDefaultWallet ?? null).toBeNull()
      expect(res.errors?.length).toBeGreaterThan(0)
      expect(serverFaults(res.errors)).toEqual([])
    })

    const itKnownUsername = SMOKE.knownUsername ? it : it.skip
    itKnownUsername(
      "API-READ-09: recipient lookup resolves the known username to a wallet",
      async () => {
        const { accountDefaultWallet } = await gqlOk<{
          accountDefaultWallet: { id: string; walletCurrency: string }
        }>(
          `query smokeKnownRecipient($username: Username!) {
            accountDefaultWallet(username: $username) { id walletCurrency }
          }`,
          { username: SMOKE.knownUsername },
        )
        expect(accountDefaultWallet.id).toBeTruthy()
        expect(["USD", "BTC", "USDT"]).toContain(accountDefaultWallet.walletCurrency)
      },
    )

    it("API-READ-10: account data is refused without a session", async () => {
      const res = await gql<{ me: { id: string } | null }>(
        `query smokeAnonMe { me { id } }`,
      )
      expect(res.data?.me ?? null).toBeNull()
    })

    it("API-READ-11: flag and cutover state resolve", async () => {
      const res = await gql<{ cashWalletCutover: { state: string } | null }>(
        `query smokeCutover { cashWalletCutover { state cutoverVersion updatedAt } }`,
      )
      expect(serverFaults(res.errors)).toEqual([])
      expect(res.data?.cashWalletCutover?.state).toBeTruthy()
    })
  })

  const describeWs = SMOKE.wsEndpoint ? describe : describe.skip
  describeWs("websocket", () => {
    it("API-READ-12: realtimePrice subscription delivers a price", async () => {
      // The live price feed both apps keep open, on the separate ws host.
      const client = createClient({
        url: SMOKE.wsEndpoint as string,
        webSocketImpl: WebSocket,
        retryAttempts: 0,
      })
      try {
        const first = await new Promise<{
          data?: {
            realtimePrice: {
              errors: Array<{ message: string }>
              realtimePrice: { btcSatPrice: { base: number } } | null
            }
          } | null
          errors?: readonly unknown[]
        }>((resolve, reject) => {
          const timer = setTimeout(
            () => reject(new Error(`no price from ${SMOKE.wsEndpoint} within 20s`)),
            20000,
          )
          const settle = (fn: () => void) => {
            clearTimeout(timer)
            fn()
          }
          client.subscribe(
            {
              query: `subscription smokeRealtimePriceWs($currency: DisplayCurrency!) {
                realtimePrice(input: { currency: $currency }) {
                  errors { message }
                  realtimePrice { timestamp btcSatPrice { base offset } }
                }
              }`,
              variables: { currency: "USD" },
            },
            {
              next: (value) => settle(() => resolve(value as never)),
              error: (err) =>
                settle(() => reject(err instanceof Error ? err : new Error(String(err)))),
              complete: () =>
                settle(() => reject(new Error("subscription completed without data"))),
            },
          )
        })
        expect(first.errors ?? []).toEqual([])
        expect(first.data?.realtimePrice.errors).toEqual([])
        expect(first.data?.realtimePrice.realtimePrice?.btcSatPrice.base).toBeGreaterThan(
          0,
        )
      } finally {
        await client.dispose()
      }
    })
  })

  const describeAccount = SMOKE.hasAccountA ? describe : describe.skip
  describeAccount("with the smoke account", () => {
    let token: string

    beforeAll(async () => {
      token = await login(SMOKE.phoneA, SMOKE.code)
    })

    it("API-READ-20: home screen data resolves, balances included", async () => {
      const { me } = await gqlOk<{
        me: {
          id: string
          defaultAccount: {
            level: string
            wallets: Array<{ id: string; walletCurrency: string; balance: number }>
          }
        }
      }>(
        `query smokeHome {
          me {
            id
            language
            username
            defaultAccount {
              id
              level
              displayCurrency
              defaultWalletId
              wallets { id walletCurrency balance }
            }
          }
        }`,
        {},
        token,
      )
      expect(me.id).toBeTruthy()
      expect(me.defaultAccount.wallets.length).toBeGreaterThan(0)
      for (const wallet of me.defaultAccount.wallets) {
        expect(typeof wallet.balance).toBe("number")
      }
    })

    // Screens behind the home screen. Each may legitimately answer with a
    // business error (feature off, nothing on file, level too low), so the
    // assertion is only that the server did not fault.
    //
    // API keys are deny-by-default: a read-only key reaches the wallet and
    // bank data but not the account-management screens. With a key those
    // fields are checked the other way round (API-READ-22: the refusal must
    // hold), so a run never reports a refused screen as a healthy one.
    const keyRefusal = /API keys cannot access/i
    const sessionOnlyScreens: Array<[string, string]> = [
      [
        "latestAccountUpgradeRequest",
        `{ latestAccountUpgradeRequest { errors { message } upgradeRequest { __typename } } }`,
      ],
      [
        "fygaroTopupAllowance",
        `{ fygaroTopupAllowance { unavailableReason errors { message } } }`,
      ],
      ["cashoutRate", `{ cashoutRate { exchangeRate feeBasisPoints } }`],
      ["myReferrals", `{ myReferrals { totalInvites acceptedCount } }`],
      ["bridgeKycStatus", `{ bridgeKycStatus }`],
      ["bridgeKycRejectionReasons", `{ bridgeKycRejectionReasons }`],
    ]
    const keyReachableScreens: Array<[string, string]> = [
      ["supportedBanks", `{ supportedBanks { name } }`],
    ]

    it.each(
      SMOKE.apiKey
        ? keyReachableScreens
        : [...sessionOnlyScreens, ...keyReachableScreens],
    )("API-READ-21: %s answers without a server fault", async (field, selection) => {
      const res = await gql(`query smokeProbe_${field} ${selection}`, {}, token)
      const messages = (res.errors ?? []).map((e) => e.message)
      if (messages.length) {
        // eslint-disable-next-line no-console
        console.log(`${field}: ${messages.join("; ")}`)
      }
      expect(serverFaults(res.errors)).toEqual([])
      // A screen the key is supposed to reach must not be refused to it.
      expect(messages.filter((m) => keyRefusal.test(m))).toEqual([])
      expect(res.data !== undefined || messages.length > 0).toBe(true)
    })

    const itWithKey = SMOKE.apiKey
      ? it.each(sessionOnlyScreens)
      : it.skip.each(sessionOnlyScreens)
    itWithKey(
      "API-READ-22: %s stays closed to a read-only API key",
      async (field, selection) => {
        const res = await gql(`query smokeProbe_${field} ${selection}`, {}, token)
        const messages = (res.errors ?? []).map((e) => e.message)
        expect(messages.some((m) => keyRefusal.test(m))).toBe(true)
      },
    )
  })
})
