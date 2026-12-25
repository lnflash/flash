import { InvalidLnurlError } from "@domain/errors"
import { WalletCurrency } from "@domain/shared"
import { checkedToLunurl } from "@domain/wallets"
import Ibex from "@services/ibex/client"
import { baseLogger } from "@services/logger"
import { WalletsRepository } from "@services/mongoose"
import {
  internalTargetOf,
  isDeliberateInternalUrl,
  validatePublicHttpUrl,
} from "@utils/ssrf-guard"

import { AbuseStrikeReasons, recordAbuseStrike } from "./record-abuse-strike"

export const updateExternalWallet = async ({
  accountId,
  lnurlp,
}: {
  accountId: AccountId
  lnurlp: string
}): Promise<Wallet | ApplicationError> => {
  const checkedLnurl = checkedToLunurl(lnurlp)

  if (checkedLnurl instanceof Error) return checkedLnurl

  // The LNURL-pay route fetches this address for anyone who asks, so one that
  // points at our own network is refused here already. That route checks every
  // hop again, so an address that can't be decoded or resolved right now is let
  // through: a fault at IBEX or in DNS must not stop a wallet from being set up.
  const decoded = await Ibex.decodeLnurl({ lnurl: checkedLnurl })
  if (!(decoded instanceof Error) && decoded.decodedLnurl) {
    const url = await validatePublicHttpUrl(decoded.decodedLnurl)
    const target = internalTargetOf(url)
    if (target) {
      baseLogger.warn(
        { err: url, accountId },
        "updateExternalWallet: refused an address inside our own network",
      )
      // Only an address that says so itself. A public name that resolves inside
      // can be a DNS fault at the customer's wallet provider. Fired, not awaited.
      if (target === "named") {
        recordAbuseStrike({
          accountId,
          reason: isDeliberateInternalUrl(decoded.decodedLnurl)
            ? AbuseStrikeReasons.internalService
            : AbuseStrikeReasons.internalTarget,
        })
      }
      return new InvalidLnurlError()
    }
  }

  return WalletsRepository().upsertExternal({
    accountId,
    currency: WalletCurrency.Btc,
    lnurlp: checkedLnurl,
  })
}
