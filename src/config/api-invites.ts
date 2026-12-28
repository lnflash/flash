import { yamlConfig } from "./yaml"

/**
 * How many invites a day an account may send with an API key. Undefined for an
 * account that isn't an approved partner: it can't send any.
 */
export const getApiInviteDailyLimit = (
  accountId: AccountId,
  config: YamlSchema = yamlConfig,
): number | undefined =>
  config.apiInvites?.partners.find((partner) => partner.accountId === accountId)
    ?.dailyLimit
