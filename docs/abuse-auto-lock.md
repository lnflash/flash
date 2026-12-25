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
| `invalid-invoice-amount` | `lnUsdInvoiceCreate` with a negative amount. Zero is not struck: it returns an invoice of open amount |
| `foreign-wallet-send`       | the wallet-id middleware refuses a send or cash-out whose `walletId` belongs to another account: every on-chain, Lightning, LNURL and intraledger send mutation (BTC and USD, send-all included), `requestCashout` and `initiateCashout` (`src/servers/middlewares/wallet-id.ts`); also an `initiateCashout` with another account's offer (`src/app/offers/CashoutManager.ts`)                                                                                  |
| `invalid-withdrawal-amount` | `bridgeRequestWithdrawal` refuses an amount that is negative, non-finite or not a plain decimal with at most 6 places. An exact zero (`0`, `0.00`, `0.000000`) is refused without a strike, because an app USDT balance in fractional cents can round to `0.00`                                                                                                  |
| `forged-id`                 | on the same send and cash-out mutations, a `walletId` the `WalletId` scalar refuses (not a UUID, or the all-zero UUID); on `initiateCashout`, a malformed or all-zero `offerId`; a made-up UUID (all zeros, or its first eight digits all the same) as `bankAccountId` (`requestCashout`), `externalAccountId` (`bridgeRequestWithdrawal`) or `withdrawalId` (`bridgeInitiateWithdrawal`), when the call is refused |
| `planted-code` | an account upgrade request or a bank account update request whose text holds an HTML tag used for scripts (`<script`, `<img`, `<iframe` and the like), a template (`{{`, `{%`), an event handler (`onerror=`) or a script address (`javascript:`). The same check covers the name, type and email on a Bridge KYC link (`bridgeInitiateKyc`) and the details of a Bridge external account (`bridgeCreateExternalAccount`), the legal name on a virtual card (`virtualCardStart`) and the contact of an invite (`createInvite`). Any `<`, `>`, doubled brace or `style=` is refused, but a stray one is not struck (`src/domain/shared/plain-text.ts`) |
| `internal-target` | `updateExternalWallet` with an LNURL whose decoded address names our own network (localhost, a private IP address). When the payee's address only turns out to point inside while the public LNURL-pay route is being served, the strike is counted and reported but never locks. The same goes for a `callbackEndpointAdd` address of localhost or on a LAN, because a developer can type it by mistake |
| `internal-service` | `updateExternalWallet` or `callbackEndpointAdd` with the address of a Kubernetes service, the cloud metadata service, or an IP address in disguise (`0x7f000001`, `[::ffff:127.0.0.1]`). Nobody types those by mistake, so it locks on the first strike. With an API key it is only reported |
| `blocked-email-domain` | `userEmailRegistrationInitiate` with an address at a domain on `blockedEmailDomains` (`src/config/schema.ts`), or at a subdomain of one. Locks on the first strike: the owner asked for every account that uses such a domain to be blocked |

Not strikes, because a real user of the apps can cause them: a wrong PIN, an
amount over a limit or the balance, an amount below the Bridge minimum, a
mistyped address, an unknown but well-formed recipient, and any well-formed id
that is simply not found (a stale offer, an expired withdrawal, a bank account
removed in ERPNext, a wallet id that matches no wallet). Only a made-up UUID
(`isMadeUpUuid`) is struck regardless, because no record is given one. Queries and mutations
that move no money out (invoice and address creation) are not struck either,
except a negative invoice amount.

### Another account's wallet: locked on the first try

`foreign-wallet-send` does not wait for a second strike and does not depend on
Redis (nor do `blocked-email-domain` and `internal-service`). It applies to everyone, API keys included. A wallet id that matches no
wallet gets the same answer as another account's, and no strike.

Known ways a genuine customer could trip it:

- An unpaid eCash Card top-up saved on a phone keeps the wallet of the account
  that started it, and signing out does not clear it. Resuming it after signing
  in to a different account asks to pay from the first account's wallet.
- An API client that puts the recipient's wallet in `walletId`.

## The ownership check on every payment

The middleware is the first line. Behind it, the IBEX calls that take money out
of a wallet accept only a `SpendableWalletId`, which only `authorizeWalletSpend`
(`src/app/wallets/authorize-wallet-spend.ts`) makes, after comparing the wallet's
owner with the caller. A new kind of payment that skips it does not compile. It
refuses and posts `transfer / rejected` with step `foreign-wallet-spend`, but does
not lock: a wallet that got that far is a fault in our code, not the caller's.

### API-key callers

A request authenticated with an API key (its session id starts with `apikey:`,
see `isApiKeySessionId` in `src/domain/api-keys`) is a merchant's script, and a
script can retry a mistyped id (a trailing space, say) on its own. For `forged-id`,
`invalid-invoice-amount` and `invalid-withdrawal-amount` such a request is still
counted, but behaves as `log-only` whatever `abuseAutoLock.mode` says: crossing the threshold posts
`would-auto-lock` (with `configuredMode` and `cappedTo: log-only` in its meta),
the account is never locked and its keys are never revoked. The callers pass
`maxMode: "log-only"` to `recordAbuseStrike`. `invalid-send-amount`
and `foreign-wallet-send` are not capped.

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
on the second strike within an hour. `foreign-wallet-send`, `blocked-email-domain` and `internal-service` ignore it. Keep `blockDuration` equal to `duration`.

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

## The addresses of a locked account

The edge guard (lnflash/deployments, `tf-modules/edge/guard`) blocks the addresses of
automatically locked accounts for 30 days. It reads them from `GET /edge/addresses` on
the trigger server, which no ingress reaches (`src/app/accounts/edge-addresses.ts`).
Left out, for a person to decide: an address any other open account has used (after two
such locks, only one that was a week old by the last lock still counts), an account older than 30 days, and a lock made by hand. Unlocking the account lifts the
block. The guard also asks there whether customers use an address that attacks the ERP.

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
