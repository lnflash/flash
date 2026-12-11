import { createHash } from "crypto"

import { GridConfig } from "@config"
import { GridApi } from "@services/grid/api"
import { GridUnavailableError } from "@services/grid/errors"

export type VirtualCardTermsKind = "USER_TERMS" | "E_SIGN" | "PRIVACY" | "OTHER"

export type VirtualCardTermsDocument = {
  kind: VirtualCardTermsKind
  url: string
  // The provider's own type and served version; used to build the consents, never shown.
  type: string
  version: string
}

export type VirtualCardCurrentTerms = {
  version: string
  documents: VirtualCardTermsDocument[]
}

const KINDS: Record<string, VirtualCardTermsKind> = {
  LIGHTSPARK_END_USER_TERMS: "USER_TERMS",
  LIGHTSPARK_E_SIGN_CONSENT: "E_SIGN",
  LIGHTSPARK_PRIVACY_POLICY: "PRIVACY",
}

// Opaque: the first 16 hex characters of SHA-256 over the sorted `type=version` lines. It
// changes when any served version changes and names no vendor.
export const termsVersionOf = (documents: { type: string; version: string }[]): string =>
  createHash("sha256")
    .update(
      documents
        .map(({ type, version }) => `${type}=${version}`)
        .sort()
        .join("\n"),
    )
    .digest("hex")
    .slice(0, 16)

// The configured agreement types, in config order, as the provider serves them now. A
// configured type the provider does not serve is GridUnavailableError.
export const currentTerms = async (
  api: GridApi,
): Promise<VirtualCardCurrentTerms | Error> => {
  const served = await api.getAgreements()
  if (served instanceof Error) return served

  const documents: VirtualCardTermsDocument[] = []
  for (const type of GridConfig.agreementTypes) {
    const agreement = served.find((a) => a.type === type)
    if (agreement === undefined) {
      return new GridUnavailableError("A configured agreement is not served")
    }
    documents.push({
      kind: KINDS[type] ?? "OTHER",
      url: agreement.url,
      type: agreement.type,
      version: agreement.version,
    })
  }
  return { version: termsVersionOf(documents), documents }
}
