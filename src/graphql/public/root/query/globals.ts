import {
  BridgeConfig,
  Cashout,
  GridConfig,
  NETWORK,
  Topup,
  getFeesConfig,
  getGaloyBuildInformation,
  getLightningAddressDomain,
  getLightningAddressDomainAliases,
  getReferralRewardConfig,
} from "@config"

import { getSupportedCountries } from "@app/authentication/get-supported-countries"

import { getFygaroSettings } from "@services/fygaro/webhook-server/fygaro-settings"

import { GT } from "@graphql/index"
import Globals from "@graphql/public/types/object/globals"

const feesConfig = getFeesConfig()

const FYGARO_SETTINGS_WAIT_MS = 1_500

// Resolves to `undefined` if `promise` has not settled within `ms`. The
// underlying read keeps running and fills the settings cache for later calls.
const withinMs = <T>(promise: Promise<T>, ms: number): Promise<T | undefined> =>
  new Promise((resolve) => {
    const timer = setTimeout(() => resolve(undefined), ms)
    promise.then(resolve, () => resolve(undefined)).finally(() => clearTimeout(timer))
  })

const GlobalsQuery = GT.Field({
  type: Globals,
  resolve: async () => {
    // let nodesIds = await Lightning.listNodesPubkeys()
    // if (nodesIds instanceof Error) nodesIds = []

    // Fee params for the card-topup "you'll receive $X" preview. Sourced from
    // the cached Fygaro Settings; null when unavailable so the app degrades.
    // Bounded wait: `globals` is the app's startup query, so a slow ERPNext
    // must cost it the fee preview (null), never the whole response.
    const fygaroSettings = await withinMs(getFygaroSettings(), FYGARO_SETTINGS_WAIT_MS)

    return {
      nodesIds: [],
      network: NETWORK,
      lightningAddressDomain: getLightningAddressDomain(),
      lightningAddressDomainAliases: getLightningAddressDomainAliases(),
      buildInformation: getGaloyBuildInformation(),
      supportedCountries: getSupportedCountries(),
      feesInformation: {
        deposit: {
          minBankFee: `${feesConfig.depositDefaultMin.amount}`,
          minBankFeeThreshold: `${feesConfig.depositThreshold.amount}`,
          ratio: `${feesConfig.depositRatioAsBasisPoints}`,
        },
      },
      topupEnabled: Topup.Enabled,
      cashoutEnabled: Cashout.Enabled,
      bridgeEnabled: BridgeConfig.enabled,
      virtualCardEnabled: GridConfig.enabled,
      referralRewardEnabled: getReferralRewardConfig().enabled,
      fygaroTopup: fygaroSettings
        ? {
            minimumAmount: fygaroSettings.minimumTopup,
            processorFeePercent: fygaroSettings.processorFeePercent,
            processorFeeFixed: fygaroSettings.processorFeeFixed,
            flashFeePercent: fygaroSettings.flashMarginPercent,
            flashFeeFixed: fygaroSettings.flashMarginFixed,
            l1DailyLimit: fygaroSettings.dailyTopupLimits[1],
            l2DailyLimit: fygaroSettings.dailyTopupLimits[2],
            l3DailyLimit: fygaroSettings.dailyTopupLimits[3],
          }
        : null,
    }
  },
})

export default GlobalsQuery
