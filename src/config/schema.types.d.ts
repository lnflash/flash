type BuildNumberInput = {
  minBuildNumber: number
  lastBuildNumber: number
}

type RateLimitInput = {
  points: number
  duration: number
  blockDuration: number
}

// ENG-573 send guard operator switch — see `sendGuard` in src/config/schema.ts.
type SendGuardMode = "off" | "log-only" | "enforce"

type AccountLimitsConfig = {
  level: {
    0: number
    1: number
    2: number
    // ENG-573. `required` in the schema alongside 0-2, so a deployment that
    // overrides `accountLimits` without a level 3 fails validation at boot
    // rather than resolving to NaN and silently blocking every Business
    // account's sends at runtime.
    3: number
  }
}

type WebhookServer = {
  uri: string
  port: number
  // Registered with IBEX on every new webhook-bearing object.
  secret: string
  // Accepted-but-not-registered values, for the window in which pre-rotation
  // objects (a wallet's lnurlp, a handed-out on-chain address) are still
  // delivering with the secret they were created with.
  previousSecrets?: string[]
  allowedIps?: string[]
  // The organization-level IBEX Hub webhook (ENG-891).
  hub: {
    publicKey: string
    allowedIps: string[]
  }
}

type IbexConfig = {
  mock?: boolean
  clientId: string
  clientSecret: string
  environment: "production" | "sandbox"
  webhook: WebhookServer
}

type BridgeWebhookPublicKeys = {
  kyc: string
  deposit: string
  transfer: string
  external_account: string
}

type BridgeWebhook = {
  port: number
  publicKeys: BridgeWebhookPublicKeys
  timestampSkewMs: number
  replaySecret?: string
}

type BridgeWithdrawalFeeEstimateConfig = {
  bridgeFixedFeePercent?: number
  usdtTransferGasLimit?: number
  gasPriceBufferMultiplier?: number
  ethereumGasRpcUrls?: string[]
  ethUsdPriceUrl?: string
  timeoutMs?: number
  cacheTtlMs?: number
  fallbackGasPriceGwei?: number
  ethUsdFallback?: number
}

type BridgeKycCountryAllowlistSource = "config" | "erpnext"

type BridgeKycCountryAllowlistConfig = {
  enabled: boolean
  source: BridgeKycCountryAllowlistSource
  defaultCountries: string[]
}

type BridgeKycGateConfig = {
  requireVerifiedEmail: boolean
  countryAllowlist: BridgeKycCountryAllowlistConfig
}

type BridgeConfig = {
  enabled: boolean
  apiKey: string
  baseUrl: string
  minWithdrawalAmount: number
  developerFeePercent: number
  developerFeeMaxUsd?: number
  virtualAccountFeeCap?: boolean
  withdrawalFeeEstimate?: BridgeWithdrawalFeeEstimateConfig
  timeoutMs?: number
  kycGate: BridgeKycGateConfig
  webhook: BridgeWebhook
}

type GridTestIdentity = {
  birthDate: string
  idType: string
  identifier: string
  addressLine1: string
  city: string
  state: string
  postalCode: string
  country: string
}

type GridWebhookConfig = {
  publicKey: string
}

type GridLoadConfig = {
  enabled: boolean
  rail: "none" | "sandbox"
  allowedAccountIds: string[]
  minCents: number
  maxCents: number
  dailyCents: number
  dayStartUtcHour: number
  sandboxFailAmountCents: number
  reconcileIntervalMs: number
  reviewAfterMs: number
}

type GridConfig = {
  enabled: boolean
  sandboxTools: boolean
  baseUrl: string
  clientId: string
  clientSecret: string
  timeoutMs: number
  minAccountLevel: number
  agreementTypes: string[]
  fallbackEmailDomain: string
  testIdentity: GridTestIdentity
  webhook: GridWebhookConfig
  load: GridLoadConfig
}

type FygaroWebhookConfig = {
  port: number
  secrets: Record<string, string>
  timestampSkewMs: number
}

type FygaroConfig = {
  enabled: boolean
  webhook: FygaroWebhookConfig
  credit: {
    enabled: boolean
  }
  checkout: {
    enabled: boolean
    buttonUrl: string
    keyId: string
    ttlSeconds: number
  }
  float: {
    floorUsd: number
    criticalFloorUsd: number
    criticalRunwayDays: number
    checkIntervalMs: number
    fundUrl: string
  }
  retry: {
    enabled: boolean
    lookbackDays: number
    maxPerSweep: number
  }
}

type PaymentSplitsConfig = {
  enabled: boolean
  maxAttempts: number
  minShareCents: number
  loopIntervalMs: number
  executorTimeBudgetMs: number
  claimGraceMs: number
  reconcileIntervalMs: number
  cronIntervalMs: number
  shadowAlertAfterMs: number
}

type CashoutEmail = {
  to: string
  from: string
  subject: string
}

type SendGridConfig = {
  apiKey: string
}

type YamlSchema = {
  name: string
  lightningAddressDomain: string
  lightningAddressDomainAliases: string[]
  locale: string
  displayCurrency: {
    symbol: string
    code: string
  }
  funder: string
  dealer: {
    usd: {
      hedgingEnabled: boolean
    }
  }
  ratioPrecision: number
  buildVersion: {
    android: BuildNumberInput
    ios: BuildNumberInput
  }
  rewards: {
    enableIpProxyCheck: boolean
    denyPhoneCountries: string[]
    allowPhoneCountries: string[]
    denyIPCountries: string[]
    allowIPCountries: string[]
    denyASNs: string[]
    allowASNs: string[]
  }
  referralReward: {
    enabled: boolean
    tiers: { upToCount: number; amountCents: number }[]
  }
  coldStorage: {
    minOnChainHotWalletBalance: number
    minRebalanceSize: number
    maxHotWalletBalance: number
  }
  bria: {
    hotWalletName: string
    queueNames: {
      fast: string
    }
    coldStorage: {
      walletName: string
      hotToColdRebalanceQueueName: string
    }
  }
  lndScbBackupBucketName: string
  admin_accounts: {
    role: string
    phone: string
  }[]
  test_accounts: {
    phone: string
    code: string
  }[]
  rateLimits: {
    requestCodePerLoginIdentifier: RateLimitInput
    requestCodePerIp: RateLimitInput
    failedLoginAttemptPerLoginIdentifier: RateLimitInput
    failedLoginAttemptPerIp: RateLimitInput
    invoiceCreateAttempt: RateLimitInput
    invoiceCreateForRecipientAttempt: RateLimitInput
    onChainAddressCreateAttempt: RateLimitInput
    paymentSendAttempt: RateLimitInput
    paymentSendDailyAttempt: RateLimitInput
    // Optional for the same reason as sendGuard below: older deployment yamls
    // do not carry it and the schema default fills it in.
    abuseStrike?: RateLimitInput
    // Optional for the same reason: the schema default fills them in.
    posOnChainAddressCreateAttempt?: RateLimitInput
    posOnChainAddressCreatePerIpAttempt?: RateLimitInput
    posOnChainSupportedPerIp?: RateLimitInput
    posOnChainCreatePerIp?: RateLimitInput
    posOnChainStatusPerIp?: RateLimitInput
  }
  accounts: {
    initialStatus: string
    initialWallets: WalletCurrency[]
    enablePhoneCheck: boolean
    enableIpCheck: boolean
    enableIpProxyCheck: boolean
    denyPhoneCountries: string[]
    allowPhoneCountries: string[]
    denyIPCountries: string[]
    allowIPCountries: string[]
    denyASNs: string[]
    allowASNs: string[]
  }
  accountLimits: {
    withdrawal: AccountLimitsConfig
    intraLedger: AccountLimitsConfig
    tradeIntraAccount: AccountLimitsConfig
  }
  // ENG-573 send guard operator switch. Optional here because a deployment
  // yaml written before this key existed simply doesn't have it; the schema
  // default fills it in and getSendGuardMode() coerces anything unexpected.
  sendGuard?: {
    mode?: SendGuardMode
  }
  // Abuse auto-lock operator switch — see `abuseAutoLock` in src/config/schema.ts.
  abuseAutoLock?: {
    mode?: SendGuardMode
  }
  spamLimits: {
    memoSharingSatsThreshold: number
    memoSharingCentsThreshold: number
  }
  ipRecording: {
    enabled: boolean
    proxyChecking: {
      enabled: boolean
    }
  }
  fees: {
    deposit: {
      defaultMin: number
      threshold: number
      ratioAsBasisPoints: number
    }
    withdraw: {
      method: string
      ratioAsBasisPoints: number
      threshold: number
      daysLookback: number
      defaultMin: number
    }
  }
  onChainWallet: {
    dustThreshold: number
    minConfirmations: number
    scanDepth: number
    scanDepthOutgoing: number
    scanDepthChannelUpdate: number
    btcDenominatedSendMarginBps?: number
  }
  swap: {
    loopOutWhenHotWalletLessThan: number
    lnd1loopRestEndpoint: string
    lnd2loopRestEndpoint: string
    lnd1loopRpcEndpoint: string
    lnd2loopRpcEndpoint: string
    swapOutAmount: number
    swapProviders: Array<SwapProvider>
    feeAccountingEnabled: boolean
  }
  userActivenessMonthlyVolumeThreshold: number
  cronConfig: {
    rebalanceEnabled: boolean
    swapEnabled: boolean
    lndTasksEnabled: boolean
  }
  captcha: {
    mandatory: boolean
  }
  skipFeeProbeConfig: { pubkey: string[]; chanId: string[] }
  smsAuthUnsupportedCountries: string[]
  whatsAppAuthUnsupportedCountries: string[]
  smsAuthBlockedCountries: string[]
  whatsAppAuthBlockedCountries: string[]
  blockedEmailDomains: string[]
  ibex: IbexConfig
  bridge: BridgeConfig
  grid: GridConfig
  exchangeRates: StaticRates
  jmdDisplayRate?: {
    useCashoutRate?: boolean
    refreshSeconds?: number
  }
  cashout: {
    enabled: boolean
    skipPayment?: boolean
    minimum: {
      amount: number
      currency: string
    }
    maximum: {
      amount: number
      currency: string
    }
    accountLevel: 0 | 1 | 2
    fee: number
    maxFeeCents?: number
    duration: number
    email: CashoutEmail
  }
  topup: {
    enabled: boolean
  }
  fygaro: FygaroConfig
  paymentSplits?: PaymentSplitsConfig
  sendgrid: SendGridConfig
  frappe: FrappeConfig
  fcmTopics: {
    default: boolean // whether this topic should be subscribed to by default
    name: string
  }[]
  apiKeys?: {
    maxKeysPerAccount?: number
    defaultRequestsPerMinute?: number
    minAccountAgeDaysForMoneyScopes?: number
  }
  // Accounts approved to send invites with an API key — see `apiInvites` in
  // src/config/schema.ts. Optional: a deployment yaml without the key approves
  // nobody.
  apiInvites?: {
    partners: { accountId: string; dailyLimit: number }[]
  }
  // Switch for POST /nostr/accounts on the trigger port — see
  // `nostrAccountsEndpoint` in src/config/schema.ts. Optional: a deployment
  // yaml without the key reads as off.
  nostrAccountsEndpoint?: {
    enabled?: boolean
  }
}

type FrappeCredentials = {
  apiKey: string
  apiSecret: string
}

type FrappeConfig = {
  url: string
  sitename: string
  credentials: FrappeCredentials
}

type CurrencyCode = string

type PriceSpread = {
  bid: number
  ask: number
}

type StaticRates = {
  [key: CurrencyCode]: {
    [key: CurrencyCode]: PriceSpread
  }
}
