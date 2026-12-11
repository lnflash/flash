import { GridConfig } from "@config"
import { IdentityRepository } from "@services/kratos"

// The cardholder email the provider requires. The account's Kratos email when it is verified,
// else a Flash-owned fallback address. A Kratos error gives the fallback. Never logged, never
// stored by us.
export const customerEmail = async (account: Account): Promise<string> => {
  const fallback = `card-${account.id}@${GridConfig.fallbackEmailDomain}`
  try {
    const identity = await IdentityRepository().getIdentity(account.kratosUserId)
    if (identity instanceof Error) return fallback
    if (identity.emailVerified === true && typeof identity.email === "string") {
      const email = identity.email.trim()
      if (email.length > 0) return email
    }
    return fallback
  } catch {
    return fallback
  }
}
