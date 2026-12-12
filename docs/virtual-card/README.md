# Virtual card

A virtual card lets a Flash account pay online through the card issuing provider. It is off
unless `grid.enabled` is true.

## Config

Every `grid` key, its default, and what it does.

| Key | Default | What it does |
| --- | --- | --- |
| `enabled` | `false` | Turns the card on for this environment. |
| `sandboxTools` | `false` | Shows the sandbox test buttons. Needs `enabled` as well. |
| `baseUrl` | provider sandbox API base | Base URL for provider API calls. |
| `clientId` | empty | Sandbox provider client id. |
| `clientSecret` | empty | Sandbox provider client secret. |
| `timeoutMs` | `10000` | Timeout for one provider call, in milliseconds. |
| `minAccountLevel` | `1` | Lowest account level that may use the card. |
| `agreementTypes` | the three sandbox agreement types | Which agreements are sent and must be accepted. |
| `fallbackEmailDomain` | `getflash.io` | Domain for the fallback cardholder email. |
| `testIdentity` | built-in sandbox values | Fixed identity used only by the test tools. |
| `webhook.publicKey` | empty | Public key used to verify webhook signatures. |

## Keys

The keys are the provider's sandbox only: `clientId`, `clientSecret` and
`webhook.publicKey`. The key picks which of the provider's environments the app talks to, and
only sandbox keys belong here. There is no production use yet: the test tools and the fixed
test identity are sandbox only. Test tools need both `enabled` and `sandboxTools`.

The cardholder email is the account's verified email when it has one, else
`card-<accountId>@<fallbackEmailDomain>`. It is never logged.

The agreements sent are the types in `agreementTypes`. When the provider serves a new version,
the app shows the new terms and asks the customer to accept again.

## Webhook

The provider calls `POST /webhooks/card` on the API host.

| Answer | Meaning |
| --- | --- |
| `503` | The card is off. |
| `401` | Signature check failed. |
| `400` | Body is not a valid event. |
| `200` | Handled. Also: duplicate, or older than 29 days and ignored. |
| `500` | Provider retries. Either the handler failed, or the same event is still being worked on. A claim older than 120 s is taken over. |

## Turning it on for an environment

1. Put `clientId` and `clientSecret` in the environment's secrets.
2. Copy the webhook public key into `grid.webhook.publicKey`.
3. Point the provider's webhook URL at `POST /webhooks/card`.
4. Set `enabled: true`, and `sandboxTools: true` for the test buttons.
5. Apply the environment.

## Card loads

A load moves dollars from the user's Cash wallet to the Flash bank-owner wallet, then the
funding rail credits the card's account. A definite card-side failure is refunded the same way
back.

Who can load: only accounts in `grid.load.allowedAccountIds`; an empty list means nobody.
Switching `load.enabled` off stops new loads only; open loads still finish. While loading is
off, or the account is off the allowlist, `lastLoad`, `loads` and the "Visa card" label
disappear from the app, though open loads still finish. When `grid.enabled` is off, nothing
reconciles at all.

The eight states are PENDING_DEBIT, DEBITED, CREDITING, CREDITED, REFUNDING, REFUNDED, FAILED
and NEEDS_REVIEW. A reconciler runs every 30 seconds. An answer that cannot tell paid from
unpaid never ends in FAILED, never refunds and never mints a second refund invoice: it waits
10 minutes, then NEEDS_REVIEW with an ops alert.

**On TEST, wallets hold real dollars. Any outcome or step that moves money by hand
needs the owner's word first.**

TEST values: `rail: sandbox`, a $1 minimum, $5 a load, $10 a day starting at midnight in
Jamaica, and `sandboxFailAmountCents: 113`, so a $1.13 load fails on purpose and is refunded.
PROD has `load` off.

### Settling a load by hand

1. Check the card account's balance in the provider's dashboard, and the user's and the
   bank-owner's wallet history.
2. Run `node lib/debug/resolve-card-load.js --load <id> --outcome <outcome>` in an api pod.
   Outcomes per state: PENDING_DEBIT takes `debited` or `not-debited`; CREDITING takes
   `credited` or `not-credited`; REFUNDING takes `refunded` or `not-refunded`. The script is
   `src/debug/resolve-card-load.ts`.
3. The script prints the load's recorded facts first and acts only with `--yes`.
4. It refuses an outcome that contradicts the record, for example `not-debited` when the
   debit is recorded as succeeded.
5. The outcome `refunded` needs `--hash` with a refund invoice hash that is on the record.
6. Before `not-refunded` or `refunded`, a person must read the Flash bank-owner wallet's
   outgoing payments at the wallet provider, because an expired invoice is deleted there
   whether it was paid or not, so a missing invoice proves nothing.
7. A late answer for a load that already reached an end is kept on the record under
   `lateOutcomes` and raises a `late-outcome` ops event; it changes no state.

## What is logged

Logged: for each provider call, the method, path, status, provider error code and duration.
For each webhook, the event id, type and outcome.

Never logged: the reveal URL, the secret, request or response bodies, legal names, birth
dates, addresses, identifiers or IPs.

In the access log, GraphQL variables of card calls are redacted and the card webhook body is
dropped. A purchase push is sent at least once, so a rare repeat is possible.

## Turning it off

Set `grid.enabled: false` and apply.

Before `grid.enabled` is set to false, check that no card load is open: the reconciler runs
only while the card feature is on, so an open load would wait until it is on again.
