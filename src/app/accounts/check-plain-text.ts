import { ValidationError, hasMarkup, isPlantedCode } from "@domain/shared"

import { AbuseStrikeReasons, recordAbuseStrike } from "./record-abuse-strike"

// For free text that staff or a partner (ERPNext, Bridge, the card issuer)
// opens later. `fields` maps the label shown in the refusal to its text. Call
// it before anything is written or sent.
export const checkPlainText = (
  accountId: AccountId,
  fields: Record<string, string | null | undefined>,
): true | ValidationError => {
  const refused = Object.keys(fields).filter((field) => hasMarkup(fields[field]))
  if (refused.length === 0) return true

  // Fired, not awaited.
  if (Object.values(fields).some(isPlantedCode)) {
    recordAbuseStrike({ accountId, reason: AbuseStrikeReasons.plantedCode })
  }
  return new ValidationError(
    `Remove < >, double braces and code from: ${refused.join(", ")}`,
  )
}
