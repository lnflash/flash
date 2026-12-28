import { getReferralRewardConfig } from "@config"

import { InviteStatus } from "@domain/invite"
import { referralRewardAmountCents } from "@domain/invite/referral-reward"
import { PaymentSendStatus } from "@domain/bitcoin/lightning"
import { WalletCurrency } from "@domain/shared"

import { AccountsRepository, WalletsRepository } from "@services/mongoose"
import { InviteRepository } from "@services/mongoose/models/invite"

import { nextReferralRewardSeq } from "@services/mongoose/models/referral-reward-counter"
import { baseLogger } from "@services/logger"

import { referralRewardsEnabledInErp } from "./referral-settings"
import {
  accountAllowlistedForReferralPayout,
  referralPayoutAllowlistIsEmpty,
} from "./referral-payout-allowlist"

import { sendReferralRewardNotificationBestEffort } from "./send-referral-notifications"

const REWARDS_ROLE = "rewards"

type PartyPayResult = "paid" | "pending" | "failed"

const walletsFor = async (accountId: AccountId): Promise<Wallet[]> => {
  const wallets = await WalletsRepository().listByAccountId(accountId)
  return wallets instanceof Error ? [] : wallets
}

const markReward = async (
  inviteId: unknown,
  update: Record<string, unknown>,
): Promise<void> => {
  await InviteRepository.updateOne({ _id: inviteId }, { $set: update })
}

// Fired when an invited user's Bridge KYC is approved (they now have a US
// account). Pays a tiered referral reward, in USD cents, to BOTH the inviter
// and the invitee, funded from the account holding the "rewards" role.
//
// Guarantees:
//  - Idempotent & fail-closed: an atomic claim on the invite (absent ->
//    "processing") ensures a referral is processed once; a party is never
//    paid twice. A failed/partial payout is recorded (not retried) for manual
//    reconciliation rather than risking a double-pay.
//  - No stranded claims: any unexpected throw after the claim downgrades it to
//    "failed" with a rewardError; `rewardClaimedAt` is stamped at claim time so
//    an ops sweep can find rows stuck in "processing" (e.g. pod killed
//    mid-payout before any terminal mark landed).
//  - Never throws into the KYC path: all errors are caught and logged.
//  - Paused program (config.enabled=false): only a referral where the inviter
//    OR the invitee is on the ERPNext Referral Payout Allowlist proceeds (both
//    parties are then paid per the tier); the ERPNext switch still gates it.
//    An empty allowlist (the default) returns before any Mongo query.
export const awardReferralRewardOnKycApproval = async ({
  accountId,
}: {
  accountId: AccountId
}): Promise<void> => {
  try {
    const config = getReferralRewardConfig()

    // While the program is paused, only allowlisted referrals may pay. The
    // empty check comes first so the default (nobody listed) does zero Mongo
    // work, exactly as before the allowlist existed. An allowlisted invitee
    // proceeds as normal; otherwise the inviter must be allowlisted, which
    // is only knowable after the pending-invite lookup below.
    let requireAllowlistedInviter = false
    if (!config.enabled) {
      if (await referralPayoutAllowlistIsEmpty()) return
      requireAllowlistedInviter = !(await accountAllowlistedForReferralPayout(accountId))
    }

    // One reward per invitee, ever. Bridge KYC can flap back to "approved"
    // (approved -> under_review -> approved re-fires this hook), and redemption
    // history may hold more than one accepted invite — if ANY invite for this
    // account was already claimed for a reward, never pay a second one.
    const alreadyProcessed = await InviteRepository.exists({
      redeemedById: accountId,
      rewardStatus: { $exists: true },
    })
    if (alreadyProcessed) return

    // Only accepted invites that have not yet been claimed for a reward. Not the
    // ones sent with an API key: a business inviting the people it pays is not a
    // referral, and a program that sends invites could farm the reward.
    const pending = await InviteRepository.findOne({
      redeemedById: accountId,
      status: InviteStatus.ACCEPTED,
      rewardStatus: { $exists: false },
      apiKeyId: { $exists: false },
    })
    if (!pending) return // not a referred user, or already claimed

    if (requireAllowlistedInviter) {
      const inviterId = pending.inviterId?.toString() as AccountId | undefined
      if (!inviterId || !(await accountAllowlistedForReferralPayout(inviterId))) {
        // Same deferral semantics as the ERPNext switch below: the invite is
        // left ACCEPTED + unrewarded and pays on a later trigger once either
        // party is allowlisted or the program is re-enabled.
        baseLogger.info(
          { accountId, inviterId },
          "referral reward deferred: not allowlisted (program paused, neither party on the Referral Payout Allowlist)",
        )
        return
      }
    }

    // Operator kill switch (ERPNext "Referral Settings" single). Checked
    // AFTER the invite lookups (so non-referred KYC approvals never touch the
    // ERP reader or log a bogus deferral — this hook fires on EVERY Bridge KYC
    // approval) but BEFORE the atomic reward claim on purpose: returning here
    // leaves the invite ACCEPTED and unrewarded — a DEFERRED payout, not a
    // failed one. It pays on any later trigger (KYC status re-fire, or an ops
    // sweep of ACCEPTED+unrewarded invites) once the switch is re-enabled.
    // Disabled and unreadable are treated identically: no affirmative yes, no
    // money.
    const erpEnabled = await referralRewardsEnabledInErp()
    if (!erpEnabled) {
      baseLogger.info(
        { accountId },
        "referral reward deferred: ERPNext kill switch is off or unreadable",
      )
      return
    }

    // Atomic claim — only one caller flips absent -> "processing".
    const invite = await InviteRepository.findOneAndUpdate(
      { _id: pending._id, rewardStatus: { $exists: false } },
      { $set: { rewardStatus: "processing", rewardClaimedAt: new Date() } },
      { new: true },
    )
    if (!invite) return // lost the race to a concurrent caller

    // The claim is ours from here: an unexpected throw must not strand an
    // invisible "processing" row, so the remainder runs under its own catch
    // that downgrades the claim to "failed" for reconciliation. Party results
    // are hoisted so the catch can preserve evidence of any payment that
    // already went out before the throw (a re-pay must never look safe).
    let seq: number | undefined
    let inviterResult: PartyPayResult = "failed"
    let inviteeResult: PartyPayResult = "failed"
    try {
      // Reserve the global sequence number and resolve this referral's amount.
      seq = await nextReferralRewardSeq()
      const amountCents = referralRewardAmountCents(config.tiers, seq)

      if (amountCents <= 0) {
        await markReward(invite._id, {
          rewardStatus: "paid",
          rewardSeq: seq,
          rewardAmountCents: 0,
          rewardedAt: new Date(),
        })
        return
      }

      const inviterAccountId = invite.inviterId.toString() as AccountId
      const inviteeAccountId = (invite.redeemedById?.toString() ?? accountId) as AccountId

      // Resolve the funding wallet: prefer the USDT wallet (the active cash
      // wallet on every account — see accounts/create-account.ts), falling
      // back to the legacy USD wallet.
      const rewardsAccount = await AccountsRepository().findByRole(REWARDS_ROLE)
      if (rewardsAccount instanceof Error) {
        await markReward(invite._id, {
          rewardStatus: "failed",
          rewardSeq: seq,
          rewardAmountCents: amountCents,
          rewardError: "rewards account not configured",
        })
        baseLogger.error(
          { accountId, seq },
          "referral reward: no account holds the 'rewards' role",
        )
        return
      }
      const rewardsWallets = await walletsFor(rewardsAccount.id)
      const rewardsWallet =
        rewardsWallets.find((w) => w.currency === WalletCurrency.Usdt) ??
        rewardsWallets.find((w) => w.currency === WalletCurrency.Usd)
      if (!rewardsWallet) {
        await markReward(invite._id, {
          rewardStatus: "failed",
          rewardSeq: seq,
          rewardAmountCents: amountCents,
          rewardError: "rewards account has no USDT or USD wallet",
        })
        baseLogger.error(
          { accountId, seq },
          "referral reward: rewards account has no USDT or USD wallet",
        )
        return
      }

      // Recipients must hold a wallet in the funding wallet's currency —
      // send-intraledger rejects cross-currency sends.
      const payoutCurrency = rewardsWallet.currency
      const walletIdWithPayoutCurrency = async (recipientAccountId: AccountId) =>
        (await walletsFor(recipientAccountId)).find((w) => w.currency === payoutCurrency)
          ?.id

      const inviterWalletId = await walletIdWithPayoutCurrency(inviterAccountId)
      const inviteeWalletId = await walletIdWithPayoutCurrency(inviteeAccountId)
      const memo = `Flash referral reward (#${seq})`

      const payParty = async (
        recipientWalletId: WalletId | undefined,
      ): Promise<PartyPayResult> => {
        if (!recipientWalletId) return "failed"
        // Lazy-import so merely importing @app/invite doesn't pull the IBEX
        // client (and its module-load side effects) into unrelated code paths.
        const { intraledgerPaymentSendWalletIdForUsdWallet } = await import(
          "@app/payments/send-intraledger"
        )
        const { SEND_GUARD_NOT_APPLICABLE } = await import(
          "@app/payments/send-guard-optout"
        )
        const result = await intraledgerPaymentSendWalletIdForUsdWallet({
          senderWalletId: rewardsWallet.id,
          recipientWalletId,
          amount: amountCents,
          memo,
          // A referral payout is a system credit out of the rewards wallet, not
          // a user-initiated send: see SEND_GUARD_NOT_APPLICABLE. Guarding it
          // would rate-limit a payout batch against itself.
          payer: { system: "system-credit" },
          authorize: SEND_GUARD_NOT_APPLICABLE,
        })
        if (result instanceof Error) {
          baseLogger.error(
            { err: result, recipientWalletId, seq },
            "referral reward: payout returned an error",
          )
          return "failed"
        }
        if (result === PaymentSendStatus.Success) return "paid"
        // An IBEX-pending send has probably left the funding wallet: mark the
        // party rewarded (never risk a double-pay on a re-run) but keep the
        // invite in a non-terminal "pending" status so ops re-checks it.
        if (result === PaymentSendStatus.Pending) return "pending"
        return "failed"
      }

      // Pay each party independently so a single failure can't undo the other.
      inviterResult = await payParty(inviterWalletId)
      inviteeResult = await payParty(inviteeWalletId)

      const now = new Date()
      const rewardStatus =
        inviterResult === "paid" && inviteeResult === "paid"
          ? "paid"
          : inviterResult === "failed" && inviteeResult === "failed"
            ? "failed"
            : inviterResult === "failed" || inviteeResult === "failed"
              ? "partial"
              : "pending"

      const update: Record<string, unknown> = {
        rewardStatus,
        rewardSeq: seq,
        rewardAmountCents: amountCents,
      }
      // Timestamps are set for pending parties too: the money has probably
      // moved, and a missing timestamp must never invite a second payment.
      if (inviterResult !== "failed") update.inviterRewardedAt = now
      if (inviteeResult !== "failed") update.inviteeRewardedAt = now
      if (rewardStatus === "paid") update.rewardedAt = now
      else {
        update.rewardError =
          `inviter=${inviterResult} invitee=${inviteeResult} ` +
          `currency=${payoutCurrency} inviterWallet=${Boolean(inviterWalletId)} ` +
          `inviteeWallet=${Boolean(inviteeWalletId)}`
      }
      await markReward(invite._id, update)

      // Per-leg reward pushes, only for confirmed-paid legs (a "pending" IBEX
      // leg would be premature; ops reconciles those first). Fire-and-forget.
      if (inviterResult === "paid") {
        sendReferralRewardNotificationBestEffort({
          accountId: inviterAccountId,
          leg: "inviter",
          amountCents,
        })
      }
      if (inviteeResult === "paid") {
        sendReferralRewardNotificationBestEffort({
          accountId,
          leg: "invitee",
          amountCents,
        })
      }

      if (rewardStatus === "paid") {
        baseLogger.info(
          { accountId, seq, amountCents },
          "referral reward paid to both parties",
        )
      } else {
        baseLogger.error(
          { accountId, seq, rewardStatus, update },
          "referral reward not fully paid — needs manual reconciliation",
        )
      }
    } catch (err) {
      // Downgrade the claim so the row is visible to reconciliation instead of
      // stranded in "processing" forever — preserving evidence of any party
      // already paid before the throw so reconciliation can't double-pay them.
      baseLogger.error(
        { err, accountId, seq, inviterResult, inviteeResult },
        "referral reward: unexpected error after claim",
      )
      const anyPartyPaid = inviterResult !== "failed" || inviteeResult !== "failed"
      const update: Record<string, unknown> = {
        rewardStatus: anyPartyPaid ? "partial" : "failed",
        rewardError:
          `unexpected: ${String(err)} ` +
          `(inviter=${inviterResult} invitee=${inviteeResult})`,
        ...(seq !== undefined ? { rewardSeq: seq } : {}),
      }
      const now = new Date()
      if (inviterResult !== "failed") update.inviterRewardedAt = now
      if (inviteeResult !== "failed") update.inviteeRewardedAt = now
      await markReward(invite._id, update)
    }
  } catch (err) {
    // A reward failure must never break KYC approval.
    baseLogger.error({ err, accountId }, "referral reward: unexpected error")
  }
}
