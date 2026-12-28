import { AccountRoles, AccountStatus } from "@domain/accounts/primitives"
import { WalletCurrency } from "@domain/shared"

import { SMS_PUMPING_HIGH_RISK_COUNTRIES } from "./blocked-countries"

const displayCurrencyConfigSchema = {
  type: "object",
  properties: {
    code: { type: "string" },
    symbol: { type: "string" },
  },
  required: ["code", "symbol"],
  additionalProperties: false,
  default: {
    code: "USD",
    symbol: "$",
  },
} as const

const dealerConfigSchema = {
  type: "object",
  properties: {
    usd: {
      type: "object",
      properties: {
        hedgingEnabled: { type: "boolean" },
      },
      required: ["hedgingEnabled"],
    },
  },
  required: ["usd"],
  default: {
    usd: {
      hedgingEnabled: false,
    },
  },
} as const

const buildNumberConfigSchema = {
  type: "object",
  properties: {
    minBuildNumber: { type: "integer" },
    lastBuildNumber: { type: "integer" },
  },
  required: ["minBuildNumber", "lastBuildNumber"],
  additionalProperties: false,
} as const

const accountLimitConfigSchema = {
  type: "object",
  properties: {
    level: {
      type: "object",
      properties: {
        0: { type: "integer" },
        1: { type: "integer" },
        2: { type: "integer" },
        // ENG-573: Business (L3) accounts exist in prod; without a limit here
        // getAccountLimits({ level: 3 }) is NaN and the send guard fails closed.
        // `required` like its siblings: the block-level default below carries a
        // level 3, but a deployment that overrides `accountLimits` PARTIALLY
        // replaces that default wholesale, and Ajv fills nothing back in. Levels
        // 0-2 fail loudly at boot in that case; without this entry level 3 would
        // instead resolve to NaN and silently block every Business account's
        // sends at runtime. Boot-time failure is the cheaper of the two.
        3: { type: "integer" },
      },
      required: ["0", "1", "2", "3"],
      additionalProperties: false,
    },
  },
  required: ["level"],
  additionalProperties: false,
}

const rateLimitConfigSchema = {
  type: "object",
  properties: {
    points: { type: "integer" },
    duration: { type: "integer" },
    blockDuration: { type: "integer" },
  },
  required: ["points", "duration", "blockDuration"],
  additionalProperties: false,
}

// Allowlist for the Bridge KYC country gate. With
// `countryAllowlist.source: "config"` (the default) this IS the list; with
// `"erpnext"` it is only the fallback when the "Allowed Country" doctype
// cannot be read. Seeded 2026-09-01 on Jabari's instruction: the Caribbean,
// US/CA/GB, MX, SV, SN (Dakar), KE. Haiti and Cuba are deliberately absent
// (Bridge: no ACH/FedWire for HT, CU prohibited). KE is included on
// instruction although Bridge's published country table marks it ineligible
// for ACH/FedWire — ops can flip it in ERPNext without a release.
//
// The five US territories in the NANP (PR, VI, GU, AS, MP) are US persons
// Bridge can serve; Twilio Lookup reports them by territory (+1 787 ⇒ "PR"),
// not as "US", so they need their own entries. With them the list covers
// every NANP region, which schema.spec.ts pins.
export const BRIDGE_KYC_DEFAULT_COUNTRIES = [
  "JM",
  "TT",
  "BB",
  "BS",
  "DO",
  "KY",
  "AG",
  "DM",
  "GD",
  "KN",
  "LC",
  "VC",
  "BZ",
  "GY",
  "SR",
  "AW",
  "CW",
  "SX",
  "BM",
  "TC",
  "VG",
  "AI",
  "MS",
  "US",
  "PR",
  "VI",
  "GU",
  "AS",
  "MP",
  "CA",
  "GB",
  "MX",
  "SV",
  "SN",
  "KE",
]

export const configSchema = {
  type: "object",
  properties: {
    lightningAddressDomain: { type: "string", default: "pay.domain.com" },
    lightningAddressDomainAliases: {
      type: "array",
      items: { type: "string" },
      uniqueItems: true,
      default: ["pay1.domain.com", "pay2.domain.com"],
    },
    locale: { type: "string", enum: ["en", "es"], default: "en" },
    displayCurrency: displayCurrencyConfigSchema,
    funder: { type: "string", default: "FunderWallet" },
    dealer: dealerConfigSchema,
    ratioPrecision: { type: "number", default: 1000000 },
    buildVersion: {
      type: "object",
      properties: {
        android: buildNumberConfigSchema,
        ios: buildNumberConfigSchema,
      },
      default: {
        android: {
          minBuildNumber: 362,
          lastBuildNumber: 362,
        },
        ios: {
          minBuildNumber: 362,
          lastBuildNumber: 362,
        },
      },
      required: ["ios", "android"],
      additionalProperties: false,
    },
    rewards: {
      type: "object",
      properties: {
        enableIpProxyCheck: { type: "boolean" },
        allowPhoneCountries: {
          type: "array",
          items: { type: "string" },
          uniqueItems: true,
        },
        denyPhoneCountries: {
          type: "array",
          items: { type: "string" },
          uniqueItems: true,
        },
        allowIPCountries: {
          type: "array",
          items: { type: "string" },
          uniqueItems: true,
        },
        denyIPCountries: {
          type: "array",
          items: { type: "string" },
          uniqueItems: true,
        },
        allowASNs: {
          type: "array",
          items: { type: "string" },
          uniqueItems: true,
        },
        denyASNs: {
          type: "array",
          items: { type: "string" },
          uniqueItems: true,
        },
      },
      required: [
        "enableIpProxyCheck",
        "allowPhoneCountries",
        "denyPhoneCountries",
        "allowIPCountries",
        "denyIPCountries",
        "allowASNs",
        "denyASNs",
      ],
      additionalProperties: false,
      default: {
        enableIpProxyCheck: true,
        allowPhoneCountries: [],
        denyPhoneCountries: [],
        allowIPCountries: [],
        denyIPCountries: [],
        allowASNs: [],
        denyASNs: [],
      },
    },
    referralReward: {
      type: "object",
      properties: {
        // Off by default: no payouts happen until ops assigns a `rewards`
        // wallet and flips this on.
        enabled: { type: "boolean", default: false },
        // Cumulative tiers: seq 1..100 -> $5, 101..600 -> $2.50, 601+ -> $1.
        // upToCount <= 0 marks the final unbounded tier.
        tiers: {
          type: "array",
          items: {
            type: "object",
            properties: {
              upToCount: { type: "integer" },
              amountCents: { type: "integer" },
            },
            required: ["upToCount", "amountCents"],
            additionalProperties: false,
          },
          default: [
            { upToCount: 100, amountCents: 500 },
            { upToCount: 600, amountCents: 250 },
            { upToCount: 0, amountCents: 100 },
          ],
        },
      },
      required: ["enabled", "tiers"],
      additionalProperties: false,
      default: {
        enabled: false,
        tiers: [
          { upToCount: 100, amountCents: 500 },
          { upToCount: 600, amountCents: 250 },
          { upToCount: 0, amountCents: 100 },
        ],
      },
    },
    coldStorage: {
      type: "object",
      properties: {
        minOnChainHotWalletBalance: { type: "integer" },
        minRebalanceSize: { type: "integer" },
        maxHotWalletBalance: { type: "integer" },
      },
      required: ["minOnChainHotWalletBalance", "minRebalanceSize", "maxHotWalletBalance"],
      additionalProperties: false,
      default: {
        minOnChainHotWalletBalance: 1000000,
        minRebalanceSize: 10000000,
        maxHotWalletBalance: 200000000,
      },
    },
    bria: {
      type: "object",
      properties: {
        hotWalletName: { type: "string" },
        queueNames: {
          type: "object",
          properties: {
            fast: { type: "string" },
          },
          required: ["fast"],
          additionalProperties: false,
          default: {
            fast: "dev-queue",
          },
        },
        coldStorage: {
          type: "object",
          properties: {
            walletName: { type: "string" },
            hotToColdRebalanceQueueName: { type: "string" },
          },
          required: ["walletName", "hotToColdRebalanceQueueName"],
          default: {
            walletName: "cold",
            hotToColdRebalanceQueueName: "dev-queue",
          },
        },
      },
      required: ["hotWalletName", "queueNames", "coldStorage"],
      additionalProperties: false,
      default: {
        hotWalletName: "dev-wallet",
      },
    },
    lndScbBackupBucketName: { type: "string", default: "lnd-static-channel-backups" },
    admin_accounts: {
      type: "array",
      items: {
        type: "object",
        properties: {
          role: { type: "string" },
          phone: { type: "string" },
        },
        required: ["role", "phone"],
        additionalProperties: false,
      },
      contains: {
        type: "object",
        properties: {
          role: {
            const: AccountRoles.bankowner,
          },
        },
      },
      default: [
        // {
        //   role: "dealer",
        //   phone: "+16505554327",
        // },
        // {
        //   role: "funder",
        //   phone: "+16505554325",
        // },
        // {
        //   role: "bankowner",
        //   phone: "+16505554334",
        // },
        // {
        //   role: "editor",
        //   phone: "+16505554336",
        // },
      ],
      uniqueItems: true,
    },
    test_accounts: {
      type: "array",
      items: {
        type: "object",
        properties: {
          phone: { type: "string" },
          code: { type: "string" },
        },
        required: ["phone", "code"],
        additionalProperties: false,
      },
      default: [],
      uniqueItems: true,
    },
    rateLimits: {
      type: "object",
      properties: {
        requestCodePerLoginIdentifier: rateLimitConfigSchema,
        requestCodePerIp: rateLimitConfigSchema,
        failedLoginAttemptPerLoginIdentifier: rateLimitConfigSchema,
        failedLoginAttemptPerIp: rateLimitConfigSchema,
        invoiceCreateAttempt: rateLimitConfigSchema,
        invoiceCreateForRecipientAttempt: rateLimitConfigSchema,
        onChainAddressCreateAttempt: rateLimitConfigSchema,
        // ENG-573 send guard: per-account budget on send *attempts*. Property-
        // level defaults rather than `required` entries, because prod overrides
        // the whole rateLimits block (deployments flash-values.tmpl.yaml) and a
        // new required key there would fail config validation at boot.
        paymentSendAttempt: {
          ...rateLimitConfigSchema,
          default: { points: 10, duration: 60, blockDuration: 60 },
        },
        // `blockDuration` MUST match `duration` here. rate-limiter-flexible
        // rewrites the key's TTL to blockDuration on the first breach
        // (RateLimiterStoreAbstract._afterConsume -> _block), so a shorter block
        // throws the daily counter away early and grants a fresh 200 points: a
        // 3600 block against an 86400 window is really 200/hour, ~4,800/day.
        paymentSendDailyAttempt: {
          ...rateLimitConfigSchema,
          default: { points: 200, duration: 86400, blockDuration: 86400 },
        },
        // Abuse auto-lock (src/app/accounts/record-abuse-strike.ts): how many
        // strikes an account may collect inside `duration` before it is locked.
        // `points` is the number TOLERATED, so 1 locks on the second strike.
        // `blockDuration` matches `duration` for the reason given above.
        abuseStrike: {
          ...rateLimitConfigSchema,
          default: { points: 1, duration: 3600, blockDuration: 3600 },
        },
        // Public POS on-chain checkout (src/services/pos-on-chain). Property
        // defaults for the reason given on paymentSendAttempt. The merchant
        // bucket is the POS's own, not onChainAddressCreateAttempt: a merchant's
        // wallet id is public, and a 4h block on a shared bucket would let any
        // caller stop that till taking on-chain sales. No blockDuration on any
        // of them for the same reason.
        posOnChainAddressCreateAttempt: {
          ...rateLimitConfigSchema,
          default: { points: 60, duration: 3600, blockDuration: 0 },
        },
        // Per caller IP per merchant, consumed before the merchant bucket, so
        // one IP cannot spend a merchant's whole allocation.
        posOnChainAddressCreatePerIpAttempt: {
          ...rateLimitConfigSchema,
          default: { points: 10, duration: 3600, blockDuration: 0 },
        },
        posOnChainSupportedPerIp: {
          ...rateLimitConfigSchema,
          default: { points: 60, duration: 60, blockDuration: 0 },
        },
        posOnChainCreatePerIp: {
          ...rateLimitConfigSchema,
          default: { points: 60, duration: 60, blockDuration: 0 },
        },
        posOnChainStatusPerIp: {
          ...rateLimitConfigSchema,
          default: { points: 240, duration: 60, blockDuration: 0 },
        },
      },
      required: [
        "requestCodePerLoginIdentifier",
        "requestCodePerIp",
        "failedLoginAttemptPerLoginIdentifier",
        "failedLoginAttemptPerIp",
        "invoiceCreateAttempt",
        "invoiceCreateForRecipientAttempt",
        "onChainAddressCreateAttempt",
      ],
      additionalProperties: false,
      default: {
        requestCodePerLoginIdentifier: {
          points: 4,
          duration: 3600,
          blockDuration: 10800,
        },
        requestCodePerIp: {
          points: 8,
          duration: 3600,
          blockDuration: 86400,
        },
        failedLoginAttemptPerLoginIdentifier: {
          points: 8,
          duration: 1200,
          blockDuration: 3600,
        },
        failedLoginAttemptPerIp: {
          points: 20,
          duration: 21600,
          blockDuration: 86400,
        },
        invoiceCreateAttempt: {
          points: 20,
          duration: 120,
          blockDuration: 300,
        },
        invoiceCreateForRecipientAttempt: {
          points: 20,
          duration: 120,
          blockDuration: 300,
        },
        onChainAddressCreateAttempt: {
          points: 20,
          duration: 3600,
          blockDuration: 14400,
        },
      },
    },
    accounts: {
      type: "object",
      properties: {
        initialStatus: { type: "string", enum: Object.values(AccountStatus) },
        initialWallets: {
          type: "array",
          items: {
            type: "string",
            enum: Object.values(WalletCurrency),
          },
        },
        enablePhoneCheck: { type: "boolean" },
        enableIpCheck: { type: "boolean" },
        enableIpProxyCheck: { type: "boolean" },
        allowPhoneCountries: {
          type: "array",
          items: { type: "string" },
          uniqueItems: true,
        },
        denyPhoneCountries: {
          type: "array",
          items: { type: "string" },
          uniqueItems: true,
        },
        allowIPCountries: {
          type: "array",
          items: { type: "string" },
          uniqueItems: true,
        },
        denyIPCountries: {
          type: "array",
          items: { type: "string" },
          uniqueItems: true,
        },
        allowASNs: {
          type: "array",
          items: { type: "string" },
          uniqueItems: true,
        },
        denyASNs: {
          type: "array",
          items: { type: "string" },
          uniqueItems: true,
        },
      },
      required: [
        "initialStatus",
        "initialWallets",
        "enablePhoneCheck",
        "enableIpCheck",
        "enableIpProxyCheck",
        "allowPhoneCountries",
        "denyPhoneCountries",
        "allowIPCountries",
        "denyIPCountries",
        "allowASNs",
        "denyASNs",
      ],
      additionalProperties: false,
      default: {
        initialStatus: "active",
        initialWallets: ["USD", "USDT"],
        enablePhoneCheck: false,
        enableIpCheck: false,
        enableIpProxyCheck: false,
        allowPhoneCountries: [],
        denyPhoneCountries: [],
        allowIPCountries: [],
        denyIPCountries: [],
        allowASNs: [],
        denyASNs: [],
      },
    },
    accountLimits: {
      type: "object",
      properties: {
        withdrawal: accountLimitConfigSchema,
        intraLedger: accountLimitConfigSchema,
        tradeIntraAccount: accountLimitConfigSchema,
      },
      required: ["withdrawal", "intraLedger", "tradeIntraAccount"],
      additionalProperties: false,
      default: {
        withdrawal: {
          level: {
            "0": 12500,
            "1": 100000,
            "2": 5000000,
            "3": 5000000, // ENG-573 placeholder: L3 inherits L2 until the ladder is decided
          },
        },
        intraLedger: {
          level: {
            "0": 12500,
            // ENG-573 decision (2026-09-08, operator): level 1 is ONE limit,
            // $1,000, not $1,000 external / $2,000 internal. Galoy shipped them
            // split; that split was the only place the guard's rail-vs-
            // destination approximation could change an outcome, and closing it
            // downward is the conservative resolution. Every level now carries
            // equal withdrawal and intraLedger limits.
            "1": 100000,
            "2": 5000000,
            "3": 5000000, // ENG-573 placeholder: L3 inherits L2 until the ladder is decided
          },
        },
        tradeIntraAccount: {
          level: {
            "0": 200000,
            "1": 5000000,
            "2": 20000000,
            "3": 20000000, // ENG-573 placeholder: L3 inherits L2 until the ladder is decided
          },
        },
      },
    },
    // ENG-573 send guard (src/app/payments/authorize-send.ts). The guard is the
    // first Flash-side amount cap that has ever rejected anything, so it ships
    // with an operator switch rather than going straight to hard enforcement on
    // 100% of sends:
    //
    //   off       — the guard returns immediately. No Redis, no price lookup, no
    //               ops event. Sends behave exactly as they did before ENG-573.
    //   log-only  — DEFAULT. All three checks run and every would-be rejection
    //               posts a `transfer / would-reject` ops event, but the send is
    //               authorised. Read a day of those before flipping to enforce:
    //               nobody has yet measured what fraction of real traffic these
    //               numbers reject, and the ~300 prod accounts with no `level`
    //               field (174 with usernames) fall to the level-0 $125 cap.
    //   enforce   — rejections are real.
    //
    // `mode` carries a property-level default AND the block carries one, so a
    // partial yaml override can never leave it undefined (cf. accountLimits
    // level 3 above). getSendGuardMode() coerces anything unrecognised back to
    // log-only: a typo in a values file must not turn the guard into a
    // fail-closed wall in front of every send.
    sendGuard: {
      type: "object",
      properties: {
        mode: {
          type: "string",
          enum: ["off", "log-only", "enforce"],
          default: "log-only",
        },
      },
      additionalProperties: false,
      default: { mode: "log-only" },
    },
    // Abuse auto-lock operator switch, same three values and the same
    // fail-open coercion as sendGuard (getAbuseAutoLockMode()).
    //   off       — strikes are not counted.
    //   log-only  — DEFAULT. Strikes are counted and crossing the threshold
    //               posts a `would-auto-lock` ops event; nothing is locked.
    //   enforce   — the account is locked and its API keys are revoked.
    abuseAutoLock: {
      type: "object",
      properties: {
        mode: {
          type: "string",
          enum: ["off", "log-only", "enforce"],
          default: "log-only",
        },
      },
      additionalProperties: false,
      default: { mode: "log-only" },
    },
    spamLimits: {
      type: "object",
      properties: {
        memoSharingSatsThreshold: { type: "integer" },
        memoSharingCentsThreshold: { type: "integer" },
      },
      required: ["memoSharingSatsThreshold", "memoSharingCentsThreshold"],
      additionalProperties: false,
      default: {
        memoSharingSatsThreshold: 1000,
        memoSharingCentsThreshold: 50,
      },
    },
    ipRecording: {
      type: "object",
      properties: {
        enabled: { type: "boolean" },
        proxyChecking: {
          type: "object",
          properties: {
            enabled: { type: "boolean" },
          },
          required: ["enabled"],
          additionalProperties: false,
        },
      },
      required: ["enabled"],
      additionalProperties: false,
      default: {
        enabled: false,
        proxyChecking: {
          enabled: false,
        },
      },
    },
    fees: {
      type: "object",
      properties: {
        deposit: {
          type: "object",
          properties: {
            defaultMin: { type: "integer" },
            threshold: { type: "integer" },
            ratioAsBasisPoints: { type: "integer" },
          },
          required: ["defaultMin", "threshold", "ratioAsBasisPoints"],
          additionalProperties: false,
          default: { defaultMin: 3000, threshold: 1000000, ratioAsBasisPoints: 30 },
        },
        withdraw: {
          type: "object",
          properties: {
            method: {
              type: "string",
              enum: ["flat", "proportionalOnImbalance"],
            },
            ratioAsBasisPoints: { type: "integer" },
            threshold: { type: "integer" },
            daysLookback: { type: "integer" },
            defaultMin: { type: "integer" },
          },
          required: [
            "method",
            "ratioAsBasisPoints",
            "threshold",
            "daysLookback",
            "defaultMin",
          ],
          additionalProperties: false,
          default: {
            method: "flat",
            defaultMin: 2000,
            ratioAsBasisPoints: 50,
            threshold: 1000000,
            daysLookback: 30,
          },
        },
      },
      required: ["withdraw", "deposit"],
      additionalProperties: false,
      default: {
        withdraw: {
          method: "flat",
          defaultMin: 2000,
          ratioAsBasisPoints: 50,
          threshold: 1000000,
          daysLookback: 30,
        },
        deposit: { defaultMin: 3000, threshold: 1000000, ratioAsBasisPoints: 30 },
      },
    },
    onChainWallet: {
      type: "object",
      properties: {
        dustThreshold: { type: "integer" },
        minConfirmations: { type: "integer" },
        scanDepth: { type: "integer" }, // TODO: improve naming
        scanDepthOutgoing: { type: "integer" },
        scanDepthChannelUpdate: { type: "integer" },
        // Extra sent on top of the mid-price conversion when a Cash wallet pays
        // an on-chain request that names a sat amount, in basis points (50 =
        // 0.5%). See src/app/payments/usd-cents-for-sats.ts. Not in `required`:
        // deployments override this whole block without the key.
        btcDenominatedSendMarginBps: {
          type: "integer",
          minimum: 0,
          maximum: 1000,
          default: 50,
        },
      },
      required: [
        "dustThreshold",
        "minConfirmations",
        "scanDepth",
        "scanDepthOutgoing",
        "scanDepthChannelUpdate",
      ],
      additionalProperties: false,
      default: {
        dustThreshold: 5000,
        minConfirmations: 2,
        scanDepth: 360,
        scanDepthOutgoing: 2,
        scanDepthChannelUpdate: 8,
      },
    },
    swap: {
      type: "object",
      properties: {
        loopOutWhenHotWalletLessThan: { type: "integer" },
        lnd1loopRestEndpoint: { type: "string" },
        lnd2loopRestEndpoint: { type: "string" },
        lnd1loopRpcEndpoint: { type: "string" },
        lnd2loopRpcEndpoint: { type: "string" },
        swapOutAmount: { type: "integer" },
        swapProviders: {
          type: "array",
          items: { enum: ["Loop"] },
          uniqueItems: true,
        },
        feeAccountingEnabled: { type: "boolean" },
      },
      default: {
        loopOutWhenHotWalletLessThan: 200000000,
        swapOutAmount: 50000000,
        swapProviders: ["Loop"],
        lnd1loopRestEndpoint: "https://localhost:8081",
        lnd1loopRpcEndpoint: "localhost:11010",
        lnd2loopRestEndpoint: "https://localhost:8082",
        lnd2loopRpcEndpoint: "localhost:11011",
        feeAccountingEnabled: true,
      },
    },
    userActivenessMonthlyVolumeThreshold: { type: "integer", default: 100 },
    cronConfig: {
      type: "object",
      properties: {
        rebalanceEnabled: { type: "boolean" },
        swapEnabled: { type: "boolean" },
        // Gates the upstream-galoy LND/bitcoin maintenance tasks in the cron
        // server. Flash runs IBEX-custodial with no LND, so deployments set
        // this false; defaults true for upstream parity.
        lndTasksEnabled: { type: "boolean", default: true },
      },
      required: ["rebalanceEnabled", "swapEnabled"],
      additionalProperties: false,
      default: {
        rebalanceEnabled: true,
        swapEnabled: true,
        lndTasksEnabled: true,
      },
    },
    captcha: {
      type: "object",
      properties: {
        mandatory: { type: "boolean" },
      },
      required: ["mandatory"],
      additionalProperties: false,
      default: { mandatory: false },
    },
    skipFeeProbeConfig: {
      type: "object",
      properties: {
        pubkey: {
          type: "array",
          items: { type: "string", maxLength: 66, minLength: 66 },
          uniqueItems: true,
        },
        chanId: {
          type: "array",
          items: { type: "string" },
          uniqueItems: true,
        },
      },
      additionalProperties: false,
      default: {
        pubkey: [],
        chanId: [],
      },
    },
    // Countries hidden from the client's country picker (`globals
    // .supportedCountries`). This is a MARKET/PRESENTATION list, and it is
    // deliberately NOT the fraud control: a country hidden here cannot be
    // selected in the app at all, so a number in it never reaches the server
    // and the existing-user carve-out in requestPhoneCode* is unreachable for
    // it. Seeding this with the block list below would therefore lock every
    // existing account in those countries out of its own login code.
    smsAuthUnsupportedCountries: {
      type: "array",
      items: { type: "string" },
      default: [],
    },
    whatsAppAuthUnsupportedCountries: {
      type: "array",
      items: { type: "string" },
      default: [],
    },
    // Destinations that produced auth-code traffic but never a single
    // conversion, and are the origin of the 2026-08-25 SMS-pumping attack.
    // This is the FRAUD CONTROL: enforced server-side in requestPhoneCode*
    // before any Twilio spend, while the picker still offers the country so an
    // existing account there can ask for a login code and be served by the
    // carve-out. Drop a country from this list when Flash opens that market.
    //
    // Each key gets its OWN copy of the seed. Ajv's `useDefaults` assigns
    // defaults by reference, so sharing one array instance would make
    // `yamlConfig.smsAuthBlockedCountries`,
    // `yamlConfig.whatsAppAuthBlockedCountries` and this schema object the same
    // live array in every environment whose configmap sets neither key — and
    // these two keys exist precisely so they can diverge.
    //
    // See src/config/blocked-countries.ts for the no-shared-calling-code
    // invariant the gate depends on.
    smsAuthBlockedCountries: {
      type: "array",
      items: { type: "string" },
      default: [...SMS_PUMPING_HIGH_RISK_COUNTRIES],
    },
    whatsAppAuthBlockedCountries: {
      type: "array",
      items: { type: "string" },
      default: [...SMS_PUMPING_HIGH_RISK_COUNTRIES],
    },
    // Throwaway mail domains. An account that registers an address there, or
    // at a subdomain, is refused and locked. The service spells its name with
    // two r's; the one-r form is listed because anyone could register it.
    blockedEmailDomains: {
      type: "array",
      items: { type: "string" },
      default: ["guerrillamailblock.com", "guerillamailblock.com"],
    },
    ibex: {
      type: "object",
      properties: {
        mock: { type: "boolean", default: false },
        clientId: { type: "string" },
        clientSecret: { type: "string" },
        environment: { type: "string", enum: ["production", "sandbox"] },
        webhook: {
          type: "object",
          properties: {
            port: { type: "integer" },
            uri: { type: "string" },
            // The secret registered with IBEX on every NEW webhook-bearing
            // object (invoice, lnurlp, on-chain address).
            secret: { type: "string" },
            // Rotation window. IBEX binds the secret PER OBJECT at creation
            // time (src/services/ibex/client.ts sends webhookSecret on
            // addInvoice / generateBitcoinAddress / lnurlp creation), and two
            // of those objects are long-lived: a wallet's lnurlp is created
            // once at wallet creation and stored on the wallet forever, and a
            // handed-out on-chain deposit address stays valid indefinitely.
            // Rotating `secret` therefore does NOT re-key existing objects —
            // IBEX keeps delivering them with the value they were registered
            // with. Without a second accepted value those deliveries 401 and
            // settled payments silently stop crediting balances.
            //
            // So: put the outgoing value here for as long as pre-rotation
            // objects can still be paid, and drop it only once they are
            // re-registered. Entries are held to the same strength floor as
            // `secret` (a weak one is ignored, not accepted).
            previousSecrets: {
              type: "array",
              items: { type: "string" },
              default: [],
            },
            // Ibex's published source IPs / CIDRs for webhook delivery. Empty
            // disables the allowlist check (see ISL-112).
            allowedIps: {
              type: "array",
              items: { type: "string" },
              default: [],
            },
            // The organization-level IBEX Hub webhook (ENG-891), registered
            // once by hand (POST /webhooks, events ["Transactions"]) with the
            // URL <uri>/hub/transactions. Its deliveries carry no shared
            // secret; each is Ed25519-signed with a key unique to the webhook.
            hub: {
              type: "object",
              properties: {
                // Base64 of the raw 32-byte Ed25519 key that Create Webhook
                // returned. Empty: the route answers 503 to every delivery.
                publicKey: { type: "string", default: "" },
                // IBEX Hub's published delivery IPs for this environment.
                // Empty disables the check; the signature is still required.
                allowedIps: {
                  type: "array",
                  items: { type: "string" },
                  default: [],
                },
              },
              default: {},
            },
          },
        },
      },
    },
    bridge: {
      type: "object",
      properties: {
        enabled: { type: "boolean" },
        apiKey: { type: "string" },
        baseUrl: { type: "string" },
        minWithdrawalAmount: { type: "number" },
        developerFeePercent: { type: "number" },
        // Most Flash's developer fee may be on one Bridge transfer, in USD.
        // Withdrawals send a fixed developer_fee, so the cap is applied here.
        // Deposits to a virtual account are charged by Bridge itself from the
        // account's fee settings; see virtualAccountFeeCap.
        developerFeeMaxUsd: { type: "number", minimum: 0, default: 100 },
        // true: new virtual accounts carry Bridge's fee_config with
        // maximum_fee = developerFeeMaxUsd instead of a bare
        // developer_fee_percent. fee_config is a Bridge beta that Bridge must
        // enable for our developer account first; leave false until it has.
        virtualAccountFeeCap: { type: "boolean", default: false },
        withdrawalFeeEstimate: {
          type: "object",
          properties: {
            bridgeFixedFeePercent: { type: "number", default: 0.6 },
            usdtTransferGasLimit: { type: "integer", default: 65000 },
            gasPriceBufferMultiplier: { type: "number", default: 1.5 },
            ethereumGasRpcUrls: {
              type: "array",
              items: { type: "string" },
              default: [
                "https://ethereum-rpc.publicnode.com",
                "https://eth.llamarpc.com",
                "https://cloudflare-eth.com",
              ],
            },
            ethUsdPriceUrl: {
              type: "string",
              default:
                "https://api.coingecko.com/api/v3/simple/price?ids=ethereum&vs_currencies=usd",
            },
            timeoutMs: { type: "integer", default: 3000 },
            cacheTtlMs: { type: "integer", default: 60000 },
            fallbackGasPriceGwei: { type: "number", default: 30 },
            ethUsdFallback: { type: "number", default: 3000 },
          },
        },
        timeoutMs: { type: "integer", default: 10000 },
        // Gate on bridgeInitiateKyc (see src/app/bridge/kyc-gate.ts). Absent
        // key => these defaults (same pattern as referralReward).
        //
        // countryAllowlist: the user's PHONE country (Twilio Lookup) must be a
        // country Bridge can issue Flash a USD virtual account for.
        //
        // `source` picks where the allowed set comes from:
        //   "config"  — `defaultCountries` is the list. The default, so this
        //               gate is safe to deploy on its own.
        //   "erpnext" — the ERPNext "Allowed Country" doctype (flash_allowed
        //               = 1, toggled by ops at /app/allowed-country), with
        //               `defaultCountries` as the fallback when ERPNext cannot
        //               be read. Flip to this ONLY after the frappe-flash-admin
        //               reseed has run on that site: as seeded before it, the
        //               doctype ticks flash_allowed for 165 countries — NG and
        //               IN among them — and reading it would admit exactly the
        //               wave this gate exists to stop.
        //
        // No account-age rule: real users must be able to start KYC the moment
        // they sign up.
        kycGate: {
          type: "object",
          properties: {
            requireVerifiedEmail: { type: "boolean", default: false },
            countryAllowlist: {
              type: "object",
              properties: {
                enabled: { type: "boolean", default: true },
                source: {
                  type: "string",
                  enum: ["config", "erpnext"],
                  default: "config",
                },
                defaultCountries: {
                  type: "array",
                  items: { type: "string", pattern: "^[A-Z]{2}$" },
                  default: BRIDGE_KYC_DEFAULT_COUNTRIES,
                },
              },
              required: ["enabled", "source", "defaultCountries"],
              additionalProperties: false,
              default: {
                enabled: true,
                source: "config",
                defaultCountries: BRIDGE_KYC_DEFAULT_COUNTRIES,
              },
            },
          },
          required: ["requireVerifiedEmail", "countryAllowlist"],
          additionalProperties: false,
          default: {
            requireVerifiedEmail: false,
            countryAllowlist: {
              enabled: true,
              source: "config",
              defaultCountries: BRIDGE_KYC_DEFAULT_COUNTRIES,
            },
          },
        },
        webhook: {
          type: "object",
          properties: {
            port: { type: "integer" },
            publicKeys: {
              type: "object",
              properties: {
                kyc: { type: "string" },
                deposit: { type: "string" },
                transfer: { type: "string" },
                external_account: { type: "string" },
              },
              required: ["kyc", "deposit", "transfer", "external_account"],
            },
            timestampSkewMs: { type: "integer" },
            replaySecret: { type: "string" },
          },
          required: ["port", "publicKeys", "timestampSkewMs"],
        },
      },
      required: ["enabled", "apiKey", "baseUrl", "developerFeePercent", "webhook"],
    },
    // Optional, off by default. Every key carries a default so a config file
    // with no `grid` block still loads (PROD's values never carry one).
    grid: {
      type: "object",
      properties: {
        enabled: { type: "boolean", default: false },
        sandboxTools: { type: "boolean", default: false },
        baseUrl: {
          type: "string",
          default: "https://api.lightspark.com/grid/2025-10-13",
        },
        clientId: { type: "string", default: "" },
        clientSecret: { type: "string", default: "" },
        timeoutMs: { type: "integer", default: 10000 },
        minAccountLevel: { type: "integer", default: 1 },
        // The three agreement types Grid's sandbox serves (probe of 2026-12-10).
        agreementTypes: {
          type: "array",
          items: { type: "string" },
          default: [
            "LIGHTSPARK_END_USER_TERMS",
            "LIGHTSPARK_E_SIGN_CONSENT",
            "LIGHTSPARK_PRIVACY_POLICY",
          ],
        },
        fallbackEmailDomain: { type: "string", default: "getflash.io" },
        testIdentity: {
          type: "object",
          properties: {
            birthDate: { type: "string", default: "1990-01-15" },
            idType: { type: "string", default: "SSN" },
            identifier: { type: "string", default: "123-45-6789" },
            addressLine1: { type: "string", default: "100 Test Street" },
            city: { type: "string", default: "Miami" },
            state: { type: "string", default: "FL" },
            postalCode: { type: "string", default: "33101" },
            country: { type: "string", default: "US" },
          },
          additionalProperties: false,
          default: {},
        },
        webhook: {
          type: "object",
          properties: {
            publicKey: { type: "string", default: "" },
          },
          additionalProperties: false,
          default: {},
        },
        load: {
          type: "object",
          properties: {
            enabled: { type: "boolean", default: false },
            rail: { type: "string", enum: ["none", "sandbox"], default: "none" },
            allowedAccountIds: {
              type: "array",
              items: { type: "string" },
              default: [],
            },
            minCents: { type: "integer", minimum: 1, default: 100 },
            maxCents: { type: "integer", minimum: 1, default: 500 },
            dailyCents: { type: "integer", minimum: 1, default: 1000 },
            dayStartUtcHour: {
              type: "integer",
              minimum: 0,
              maximum: 23,
              default: 5,
            },
            sandboxFailAmountCents: { type: "integer", minimum: 0, default: 0 },
            reconcileIntervalMs: { type: "integer", minimum: 1000, default: 30000 },
            reviewAfterMs: { type: "integer", minimum: 60000, default: 600000 },
          },
          additionalProperties: false,
          default: {},
        },
      },
      additionalProperties: false,
      default: {},
    },
    exchangeRates: {
      type: "object",
    },
    cashout: {
      type: "object",
      properties: {
        enabled: { type: "boolean" },
        skipPayment: { type: "boolean", default: false },
        // Most the Flash service fee (`fee`, basis points) may charge on one
        // cashout, in USD cents. Dread, 2026-12-21: 2% up to $5,000, then a
        // flat $100, so a large cashout never costs more than a bank wire.
        maxFeeCents: { type: "integer", minimum: 0, default: 10000 },
      },
      required: ["enabled", "minimum", "maximum", "accountLevel"],
      default: { enabled: true },
    },
    jmdDisplayRate: {
      type: "object",
      properties: {
        // false: JMD display prices come from the market price feed (as before).
        // true: JMD display prices use the cashout settlement rate from ERPNext
        // (the weekly NCB buying rate), so balances, JMD-typed amounts and
        // cashout all quote one rate.
        useCashoutRate: { type: "boolean", default: false },
        // How often each process re-reads the rate from ERPNext.
        refreshSeconds: { type: "integer", minimum: 10, default: 60 },
      },
      additionalProperties: false,
      default: { useCashoutRate: false, refreshSeconds: 60 },
    },
    topup: {
      type: "object",
      properties: {
        enabled: { type: "boolean" },
      },
      required: ["enabled"],
      additionalProperties: false,
      // Default OFF: top-up entry points (card webview, bank-transfer-to-support)
      // stay hidden unless explicitly enabled per the v0.6.0 flag ramp.
      default: { enabled: false },
    },
    fygaro: {
      type: "object",
      properties: {
        enabled: { type: "boolean" },
        webhook: {
          type: "object",
          properties: {
            port: { type: "integer", default: 4010 },
            // HMAC shared secrets keyed by the Fygaro-Key-ID header value.
            // Multiple entries support secret rotation.
            secrets: {
              type: "object",
              additionalProperties: { type: "string" },
              default: {},
            },
            timestampSkewMs: { type: "integer", default: 300000 },
          },
          additionalProperties: false,
          default: {},
        },
        credit: {
          type: "object",
          properties: {
            enabled: { type: "boolean", default: false },
          },
          additionalProperties: false,
          // Phase gate: with credit OFF the webhook only records + notifies;
          // the treasury -> user transfer stays manual.
          default: { enabled: false },
        },
        // Server-signed checkout. With this OFF the app keeps building the
        // pre-fill URL on the device, where the customer can edit both the
        // amount and custom_reference; the webhook credit gate is the only
        // protection. Turning it ON requires a Fygaro plan that supports JWT
        // links (Pro or above) — the token is rejected by Fygaro otherwise, so
        // enabling it without the plan breaks checkout rather than degrading.
        checkout: {
          type: "object",
          properties: {
            enabled: { type: "boolean", default: false },
            // Full payment-button URL to append `?jwt=` to.
            buttonUrl: { type: "string", default: "" },
            // Which entry of `webhook.secrets` signs the token. The value lands
            // in the JWT header `kid` so Fygaro picks the matching secret,
            // which is what makes rotation a config change and nothing else.
            keyId: { type: "string", default: "" },
            // How long an authorised checkout stays payable. Long enough to
            // enter card details, short enough that a URL captured from the
            // WebView cannot be paid after the daily allowance has moved on.
            ttlSeconds: { type: "integer", default: 900 },
          },
          additionalProperties: false,
          default: { enabled: false, buttonUrl: "", keyId: "", ttlSeconds: 900 },
        },
        float: {
          type: "object",
          properties: {
            // Alert (warning) when the bankowner treasury USDT balance (the
            // auto-credit funding source) drops below this floor, in USD.
            // Default ~4x the $500 auto-credit limit so ops has runway to top
            // up.
            floorUsd: { type: "number", default: 2000 },
            // Escalate to CRITICAL below this balance, in USD. Default = the
            // largest single payment the gate will auto-credit, i.e. the point
            // where the very next top-up may fail.
            criticalFloorUsd: { type: "number", default: 500 },
            // Escalate to CRITICAL when balance / trailing-7-day daily burn is
            // under this many days, regardless of the absolute balance.
            criticalRunwayDays: { type: "number", default: 3 },
            // How often the long-running fygaro-webhook workload re-checks the
            // float (and sweeps stranded credits). The one-shot cron also runs
            // the check on its own k8s schedule; both are idempotent.
            checkIntervalMs: { type: "integer", default: 900000 },
            // Where the alert sends ops to top up: the ERPNext System Accounts
            // page with the Fund button. Per-environment override for TEST.
            fundUrl: {
              type: "string",
              default: "https://erp.flashapp.me/app/system-accounts",
            },
          },
          additionalProperties: false,
          default: {
            floorUsd: 2000,
            criticalFloorUsd: 500,
            criticalRunwayDays: 3,
            checkIntervalMs: 900000,
            fundUrl: "https://erp.flashapp.me/app/system-accounts",
          },
        },
        // Stranded-credit retry: a payment whose auto-credit failed because the
        // treasury was empty stays Fiat Received with no failure_reason. Once
        // the float is refilled this sweep re-runs the SAME idempotent credit
        // path, so nobody has to hand-credit and Mark Completed.
        retry: {
          type: "object",
          properties: {
            enabled: { type: "boolean", default: true },
            // How far back the stranded-credit sweep looks for Fiat Received /
            // no-failure_reason Fygaro rows. MUST stay below
            // MIN_CREDITED_MARKER_TTL_DAYS (30, src/services/fygaro/credited-marker.ts):
            // the Redis "already credited" marker is what stops a row whose
            // ERPNext promotion failed from being re-paid once the 24h send
            // cache is gone. Raising this past the marker TTL re-exposes rows
            // whose markers have already expired.
            lookbackDays: { type: "integer", default: 7 },
            maxPerSweep: { type: "integer", default: 20 },
          },
          additionalProperties: false,
          default: { enabled: true, lookbackDays: 7, maxPerSweep: 20 },
        },
      },
      additionalProperties: false,
      // Default OFF baseline (mirrors topup); enable per environment via overrides.
      default: { enabled: false },
    },
    // ENG-653, v2 (ENG-717): Flash-native payment splits for incoming
    // payments, settled through a shadow receive account. With this OFF the
    // webhook settle middleware builds nothing, the loop no-ops, receive
    // routing falls back to the wallet's own account and the
    // walletSplitsSet / walletSplitDelete mutations reject.
    paymentSplits: {
      type: "object",
      properties: {
        enabled: { type: "boolean", default: false },
        // Attempts per leg before a retryable error becomes a terminal
        // `failed`. Backoff between attempts is 1, 2, 4, 8... minutes,
        // so loopIntervalMs must stay at or below one minute for those steps
        // to be real.
        maxAttempts: { type: "integer", minimum: 1, default: 5 },
        // A share below this many US cents folds into the merchant's net leg
        // instead of being paid on its own.
        minShareCents: { type: "integer", minimum: 1, default: 1 },
        // Cadence of the split loop (executor + stale sweep) that runs inside
        // the long-running ibex-webhook workload. The galoy cron is a daily
        // k8s Job, too slow to execute or retry splits.
        loopIntervalMs: {
          type: "integer",
          minimum: 10000,
          maximum: 60000,
          default: 60000,
        },
        // Wall-clock budget for one executor pass. The pass keeps claiming due
        // rows until none are left or the budget is spent, so throughput is
        // not capped by a fixed batch size.
        executorTimeBudgetMs: { type: "integer", minimum: 1000, default: 45000 },
        // A newly built pending leg is not claimable until this long after it
        // was built. An LNURL send from another Flash user is marked internal
        // only after payToLnurl returns, so the payee's receive can be built
        // first; the grace lets that marker land before the executor's
        // pay-time re-check (ENG-653 decision 1).
        claimGraceMs: { type: "integer", minimum: 0, default: 120000 },
        // How often the loop re-reads recent shadow receives to build splits
        // a missed or failed webhook did not. The lookback is derived from
        // this (see splitReconcileWindowMs).
        reconcileIntervalMs: { type: "integer", minimum: 60000, default: 900000 },
        // Schedule of the galoy cronjob (owned by the chart; daily at 02:00).
        // The cron reconcile is the backstop for loop downtime and looks back
        // this long plus a margin.
        cronIntervalMs: { type: "integer", minimum: 60000, default: 86400000 },
        // A shadow holding a balance with no open leg for longer than this
        // means the fanout did not complete (stuck net leg, missed webhook):
        // customer funds in a Flash-owned account. Ops alert.
        shadowAlertAfterMs: { type: "integer", minimum: 60000, default: 600000 },
      },
      additionalProperties: false,
      default: {
        enabled: false,
        maxAttempts: 5,
        minShareCents: 1,
        loopIntervalMs: 60000,
        executorTimeBudgetMs: 45000,
        claimGraceMs: 120000,
        reconcileIntervalMs: 900000,
        cronIntervalMs: 86400000,
        shadowAlertAfterMs: 600000,
      },
    },
    frappe: {
      type: "object",
      properties: {
        url: { type: "string" },
        credentials: { type: "object" },
        erpnext: {
          type: "object",
          properties: {
            accounts: {
              type: "object",
            },
          },
        },
      },
      required: ["url", "credentials"],
    },
    sendgrid: {
      type: "object",
      required: ["apiKey"],
    },
    fcmTopics: {
      type: "array",
      items: {
        type: "object",
        properties: {
          default: { type: "boolean" },
          name: { type: "string" },
        },
        required: ["default", "name"],
        additionalProperties: false,
      },
      uniqueItems: true,
      default: [],
    },
    apiKeys: {
      type: "object",
      properties: {
        maxKeysPerAccount: { type: "integer", minimum: 1, maximum: 100, default: 10 },
        defaultRequestsPerMinute: {
          type: "integer",
          minimum: 1,
          maximum: 10000,
          default: 120,
        },
        minAccountAgeDaysForMoneyScopes: {
          type: "integer",
          minimum: 0,
          maximum: 365,
          default: 7,
        },
      },
      additionalProperties: false,
      default: {
        maxKeysPerAccount: 10,
        defaultRequestsPerMinute: 120,
        minAccountAgeDaysForMoneyScopes: 7,
      },
    },
    // Accounts that may send invites with an API key, and how many a day. Nobody
    // by default. Each invite is a text message we pay for, sent to a stranger in
    // our name, so a partner is approved here by us, not by a setting it can reach.
    //
    // Same order as nostrAccountsEndpoint below: every pod must run an image that
    // has this entry before the yaml may name the key, and the key comes out of
    // the yaml before a rollback to an older image.
    apiInvites: {
      type: "object",
      properties: {
        partners: {
          type: "array",
          items: {
            type: "object",
            properties: {
              accountId: { type: "string", pattern: "^[0-9a-f]{24}$" },
              dailyLimit: { type: "integer", minimum: 1, maximum: 1000 },
            },
            required: ["accountId", "dailyLimit"],
            additionalProperties: false,
          },
          default: [],
        },
      },
      additionalProperties: false,
      default: { partners: [] },
    },
    // Switch for POST /nostr/accounts on the trigger port
    // (src/servers/trigger-routes.ts). Off by default: unless the yaml says
    // `enabled: true` the route is not registered and the path answers 404.
    //
    // Every pod reads the same yaml and this schema refuses a key it does not
    // know, so the key may only be written once every pod runs an image that
    // has this entry:
    //   to turn on   1. release the image that has this entry, to every pod
    //                2. then set nostrAccountsEndpoint.enabled to true
    //   to go back   1. remove the nostrAccountsEndpoint key from the yaml
    //                2. only then roll back to an image without this entry
    nostrAccountsEndpoint: {
      type: "object",
      properties: {
        enabled: { type: "boolean", default: false },
      },
      additionalProperties: false,
      default: { enabled: false },
    },
  },
  required: [
    "lightningAddressDomain",
    "lightningAddressDomainAliases",
    "locale",
    "displayCurrency",
    "funder",
    "dealer",
    "ratioPrecision",
    "buildVersion",
    "rewards",
    "lndScbBackupBucketName",
    "admin_accounts",
    "test_accounts",
    "rateLimits",
    "accounts",
    "accountLimits",
    "spamLimits",
    "ipRecording",
    "fees",
    "onChainWallet",
    "swap",
    "userActivenessMonthlyVolumeThreshold",
    "cronConfig",
    "captcha",
    "skipFeeProbeConfig",
    "smsAuthUnsupportedCountries",
    "whatsAppAuthUnsupportedCountries",
    "exchangeRates",
    "cashout",
    "ibex",
    "bridge",
  ],
  additionalProperties: false,
} as const
