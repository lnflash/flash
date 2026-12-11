import { gridApi } from "@services/grid"
import { GridNotReadyError } from "@services/grid/errors"

import { checkEnabled, loadCardholder } from "./common"

export type VirtualCardLink = { url: string; expiresAt?: Date }

// The provider's identity check page, for a cardholder not yet APPROVED. The URL travels only
// in the response; it is never logged or stored.
export const createIdentityLink = async (
  account: Account,
): Promise<VirtualCardLink | Error> => {
  const enabled = checkEnabled()
  if (enabled instanceof Error) return enabled
  const cardholder = await loadCardholder(account.id)
  if (cardholder instanceof Error) return cardholder
  if (cardholder === undefined || cardholder.kycStatus === "APPROVED") {
    return new GridNotReadyError("No identity check is needed")
  }
  const link = await gridApi().createKycLink(cardholder.customerId)
  if (link instanceof Error) return link
  const result: VirtualCardLink = { url: link.kycUrl }
  if (link.expiresAt !== undefined) result.expiresAt = new Date(link.expiresAt)
  return result
}
