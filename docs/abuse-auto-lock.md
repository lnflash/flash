# Abuse auto-lock

Locks an account that keeps sending requests the Flash apps cannot produce, and
flags it for review. Code: `src/app/accounts/record-abuse-strike.ts`.

## What counts as a strike

A request only a hand-written client sends. Each is raised where the request is
already refused, is fired without being awaited (it never changes or delays the
response), and one request earns at most one strike.

| reason                      | where it is raised                                                                                                                                                                                                                                                                                                                                               |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `invalid-send-amount`       | the send guard refuses a zero, negative or malformed amount (`src/app/payments/authorize-send.ts`)                                                                                                                                                                                                                                                              |
| `foreign-wallet-send`       | the wallet-id middleware refuses a send or cash-out whose `walletId` belongs to another account: every on-chain, Lightning, LNURL and intraledger send mutation (BTC and USD, send-all included), `requestCashout` and `initiateCashout` (`src/servers/middlewares/wallet-id.ts`)                                                                                  |
| `invalid-withdrawal-amount` | `bridgeRequestWithdrawal` refuses an amount that is zero, negative, non-finite or not a plain decimal with at most 6 places                                                                                                                                                                                                                                      |
| `forged-id`                 | on the same send and cash-out mutations, a `walletId` the `WalletId` scalar refuses (not a UUID, or the all-zero UUID); on `initiateCashout`, a malformed or all-zero `offerId`; the all-zero UUID as `bankAccountId` (`requestCashout`), `externalAccountId` (`bridgeRequestWithdrawal`) or `withdrawalId` (`bridgeInitiateWithdrawal`), when the call is refused |

Not strikes, because a real user of the apps can cause them: a wrong PIN, an
amount over a limit or the balance, an amount below the Bridge minimum, a
mistyped address, an unknown but well-formed recipient, and any well-formed id
that is simply not found (a stale offer, an expired withdrawal, a bank account
removed in ERPNext, a wallet id that matches no wallet). Only the all-zero UUID
is struck regardless, because no Flash record carries it. Queries and mutations
that move no money out (invoice and address creation) are never struck.

A `foreign-wallet-send` can come from an app holding a stale wallet id after an
account switch, which is why the threshold stays at two strikes an hour.

Add a source by calling `recordAbuseStrike` where the request is refused. Never
add something a real user can do by mistake (wrong PIN, over-limit amount,
mistyped address): the outcome is a locked account.

To read an account's strike count (on TEST, say), look at the Redis key
`abuse_strike:<accountId>`, written by the rate limiter
(`RateLimitPrefix.abuseStrike`); it expires `duration` seconds after the first
strike.

## Threshold

`rateLimits.abuseStrike` in the values yaml. `points` is the number of strikes
tolerated inside `duration`; the default `{ points: 1, duration: 3600 }` locks
on the second strike within an hour. Keep `blockDuration` equal to `duration`.

## The operator switch

`abuseAutoLock.mode` in the values yaml. Default **`log-only`**. Anything
unrecognised degrades to `log-only`.

| mode       | behaviour                                                                                   |
| ---------- | ------------------------------------------------------------------------------------------- |
| `off`      | Strikes are not counted.                                                                    |
| `log-only` | Crossing the threshold posts a `customer / would-auto-lock` ops event. Nothing is locked.   |
| `enforce`  | The account is locked, its API keys are revoked, and a `customer / auto-locked` event posts. |

The send guard must not be `off`: with the guard off no amount is checked, so no
strike is ever raised.

## Turning it on

1. Deploy in `log-only` and read a week of `would-auto-lock` events. Each one
   should be an account nobody would defend.
2. Set `abuseAutoLock.mode: enforce`, `helm upgrade`, restart the api pods.

## Review and unlock

An auto-locked account carries a status comment that starts with `auto-lock:`
and names the reason. Unlocking is a person's decision, made in the admin panel
like any other lock. The API keys stay revoked after an unlock; the user creates
new ones.
