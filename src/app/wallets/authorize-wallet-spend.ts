import { hasPermissions } from "@app/accounts/has-permissions"

import { InvalidWalletForAccountError } from "@domain/accounts/errors"
import { ErrorLevel } from "@domain/shared"

import { notifyOpsEvent } from "@services/alerts/ops-events"
import { recordExceptionInCurrentSpan } from "@services/tracing"

/**
 * The ownership check every payment passes.
 *
 * The four IBEX calls that take money out of a wallet (`payInvoice`,
 * `sendOnchain`, `sendCrypto`, `payToLnurl`) accept only a `SpendableWalletId`
 * as the paying account, and this function is the only place that makes one. A
 * new way of sending money that skips the check therefore does not compile.
 * test/flash/unit/app/wallets/wallet-spend-boundary.spec.ts fails if the type is
 * cast anywhere else or a payment call of the IBEX SDK is used outside the
 * client.
 *
 * Who is paying:
 *   accountId  the signed-in caller (app session or API key). Take it from the
 *              request context, never from the wallet, or it proves nothing.
 *   system     Flash's own code moving money with no caller behind it. The
 *              name says which job; add one here only for such a job.
 *
 * This is the second line. The wallet-id middleware has already refused another
 * account's wallet, and locked the caller, before a resolver runs. A refusal
 * here means a wallet got past it, which is a fault in our code, so it is
 * reported and the payment is refused, but nobody is locked for it.
 */
export const authorizeWalletSpend = async ({
  walletId,
  payer,
}: {
  walletId: WalletId
  payer: WalletPayer
}): Promise<SpendableWalletId | ApplicationError> => {
  if ("system" in payer) return walletId as SpendableWalletId

  const owned = await hasPermissions(payer.accountId, walletId)
  if (owned instanceof Error) return owned
  if (owned) return walletId as SpendableWalletId

  const error = new InvalidWalletForAccountError()
  recordExceptionInCurrentSpan({
    error,
    level: ErrorLevel.Critical,
    fallbackMsg: "a payment from another account's wallet got past the middleware",
    attributes: { "walletSpend.accountId": payer.accountId },
  })
  notifyOpsEvent({
    flow: "transfer",
    phase: "rejected",
    status: "failed",
    accountId: payer.accountId,
    step: "foreign-wallet-spend",
    error: error.constructor.name,
    meta: { senderWalletId: walletId },
  })
  return error
}
