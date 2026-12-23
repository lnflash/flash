import { yamlConfig } from "./yaml"

export const getApiKeyConfig = () => {
  return {
    maxKeysPerAccount: yamlConfig.apiKeys?.maxKeysPerAccount ?? 10,
    // Requests/minute applied to keys without a per-key rateLimitPerMinute
    defaultRequestsPerMinute: yamlConfig.apiKeys?.defaultRequestsPerMinute ?? 120,
    // Days an account must exist before it can create a key that can move money
    minAccountAgeDaysForMoneyScopes:
      yamlConfig.apiKeys?.minAccountAgeDaysForMoneyScopes ?? 7,
  }
}
