# Abuse auto-lock

Locks an account that keeps sending requests the Flash apps cannot produce, and
flags it for review. Code: `src/app/accounts/record-abuse-strike.ts`.

## What counts as a strike

A request only a hand-written client sends. Each is raised where the request is
already refused, is fired without being awaited (it never changes or delays the
response), and each mutation field earns at most one strike. A GraphQL document
that aliases the same mutation several times can earn one strike per alias.

| reason                      | where it is raised                                                                                                                                                                                                                                                                                                                                               |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `invalid-send-amount`       | the send guard refuses a zero, negative or malformed amount (`src/app/payments/authorize-send.ts`)                                                                                                                                                                                                                                                              |
| `foreign-wallet-send`       | the wallet-id middleware refuses a send or cash-out whose `walletId` belongs to another account: every on-chain, Lightning, LNURL and intraledger send mutation (BTC and USD, send-all included), `requestCashout` and `initiateCashout` (`src/servers/middlewares/wallet-id.ts`)                                                                                  |
| `invalid-withdrawal-amount` | `bridgeRequestWithdrawal` refuses an amount that is negative, non-finite or not a plain decimal with at most 6 places. An exact zero (`0`, `0.00`, `0.000000`) is refused without a strike, because an app USDT balance in fractional cents can round to `0.00`                                                                                                  |
| `forged-id`                 | on the same send and cash-out mutations, a `walletId` the `WalletId` scalar refuses (not a UUID, or the all-zero UUID); on `initiateCashout`, a malformed or all-zero `offerId`; the all-zero UUID as `bankAccountId` (`requestCashout`), `externalAccountId` (`bridgeRequestWithdrawal`) or `withdrawalId` (`bridgeInitiateWithdrawal`), when the call is refused |

Not strikes, because a real user of the apps can cause them: a wrong PIN, an
amount over a limit or the balance, an amount below the Bridge minimum, a
mistyped address, an unknown but well-formed recipient, and any well-formed id
that is simply not found (a stale offer, an expired withdrawal, a bank account
removed in ERPNext, a wallet id that matches no wallet). Only the all-zero UUID
is struck regardless, because no Flash record carries it. Queries and mutations
that move no money out (invoice and address creation) are never struck.

A `foreign-wallet-send` could in principle come from an app holding a stale
wallet id after an account switch. The current Flash app has no account
switcher, and logging out clears its cache, so this is theoretical today; the
two-strike rule stays as margin.

### API-key callers

A request authenticated with an API key (its session id starts with `apikey:`,
see `isApiKeySessionId` in `src/domain/api-keys`) is a merchant's script, and a
script can retry a pasted wallet id (a trailing space, an id from the
merchant's other account) on its own. For `foreign-wallet-send`, `forged-id` and
`invalid-withdrawal-amount` such a request is still counted, but behaves as
`log-only` whatever `abuseAutoLock.mode` says: crossing the threshold posts
`would-auto-lock` (with `configuredMode` and `cappedTo: log-only` in its meta),
the account is never locked and its keys are never revoked. The callers pass
`maxMode: "log-only"` to `recordAbuseStrike`. `invalid-send-amount` is not
capped.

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

## What any lock does

It applies to every lock: automatic, from the admin panel, or from a Bridge fraud
recall. Closing an account does the same.

- Every request with the account's session is answered `NOT_AUTHENTICATED`
  ("Account is inactive."), so the account cannot read anything either. This holds
  even if the lock was written straight to the database.
- Its sign-in sessions are deleted, and signing in again is refused.
- It cannot create or rotate an API key, and its existing keys stop working.
- Its open websocket connections are closed within a minute.

An unlock first deletes any session that survived the lock, so everyone signs in
again. If the sign-in service is down, the unlock fails; try it again.

Lock through the admin panel (`accountUpdateStatus`), not with a database write:
only the admin path deletes the sessions, writes an audit entry and tells the
owner. The API keys of an account locked from the admin panel are refused while it
is locked but work again after an unlock; revoke them if the account was taken
over.
