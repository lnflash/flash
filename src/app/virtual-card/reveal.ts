import { gridApi } from "@services/grid"

import { checkEnabled, loadIssuedCard } from "./common"

export type VirtualCardRevealLink = { url: string; expiresAt: Date }

// The provider's short-lived page that shows the card number. The card number never reaches
// our server; this URL goes only to the caller and is never logged, stored or cached.
export const revealVirtualCard = async (
  account: Account,
): Promise<VirtualCardRevealLink | Error> => {
  const enabled = checkEnabled()
  if (enabled instanceof Error) return enabled
  const issued = await loadIssuedCard(account.id)
  if (issued instanceof Error) return issued
  const reveal = await gridApi().revealCard(issued.row.cardId)
  if (reveal instanceof Error) return reveal
  return { url: reveal.panEmbedUrl, expiresAt: new Date(reveal.expiresAt) }
}
