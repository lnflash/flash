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

## What is logged

Logged: for each provider call, the method, path, status, provider error code and duration.
For each webhook, the event id, type and outcome.

Never logged: the reveal URL, the secret, request or response bodies, legal names, birth
dates, addresses, identifiers or IPs.

In the access log, GraphQL variables of card calls are redacted and the card webhook body is
dropped. A purchase push is sent at least once, so a rare repeat is possible.

## Turning it off

Set `grid.enabled: false` and apply.
