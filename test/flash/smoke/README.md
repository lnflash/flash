# UAT Smoke Suite

Black-box smoke tests for the integrated UAT matrix. Everything runs through
the **public GraphQL API over HTTP**, no app imports, no database access, so
the same suite targets the local quickstart stack, CI, or a deployed
environment (TEST) after a release.

## Running

Local, against the quickstart stack (boots docker, funds via lnd-outside):

```bash
make smoke            # boots quickstart + runs the full suite
# or, with a stack already running:
SMOKE_DOCKER_HELPERS=true yarn test:smoke
```

## After every deploy

Deploys go to TEST first. Run this against TEST, and deploy PRODUCTION only
when it is green; then run it against PRODUCTION.

```bash
git checkout <tag or commit that was deployed>   # the schema check compares against this checkout
yarn install --frozen-lockfile

yarn test:smoke:deployed test    # after the TEST deploy
yarn test:smoke:deployed prod    # after the PRODUCTION deploy
```

The same run is available without a checkout as the **Smoke test (deployed)**
workflow in GitHub Actions (Actions tab, "Run workflow", pick the ref that was
deployed and the environment). On the jumpbox,
`scripts/post-deploy-smoke.sh <env>` in the deployments repo runs it together
with the cluster checks.

Against a deployed endpoint the suite is **read-only**: it sends queries, one
introspection request and (only when an account is configured) a login. It
never creates, changes or pays anything, so it is safe to point at production.
Two independent guards enforce that:

- every spec that calls a mutation is skipped when `SMOKE_READ_ONLY` is on,
  which is the default for any endpoint that is not localhost;
- the HTTP client refuses to send a mutation in read-only mode even if a spec
  tries, and production cannot be taken out of read-only mode at all.

What a deployed run checks, beyond the read-only parts of the UAT phases:

| ID | Spec | What it proves |
|----|------|----------------|
| API-SCHEMA-01..03 | `08-schema` | The public route serves introspection, and nothing in this checkout's `src/graphql/public/schema.graphql` is missing from it. The public route is the Apollo router, which serves the supergraph file shipped in the chart, so this catches an API release deployed with a stale supergraph. Extra items on the target are logged (`SMOKE_SCHEMA_STRICT=true` fails on them). |
| API-CONTRACT-01 | `09-client-contract` | Every operation in the mobile app's `generated.gql` validates against the live schema, for the store build the target advertises in `mobileVersions`. Static validation, so mutations are covered without being executed. |
| API-CONTRACT-01b | `09-client-contract` | Same for flash-mobile `main` (unreleased code), as a printed warning only: a merge in the app repo must not turn a healthy backend deploy red. `SMOKE_CONTRACT_STRICT=true` makes it fail. |
| API-CONTRACT-02 | `09-client-contract` | Same for the POS operations (flash-pos `main`). |
| API-READ-01..11 | `10-readonly-probes` | The queries the apps boot from return sane data: `globals` (warns when the lightning address domain is the unconfigured default), `mobileVersions` (minimum not above current), `currencyList`, `realtimePrice` in USD and JMD (positive and less than an hour old), `btcPriceList`, `businessMapMarkers`, `usernameAvailable`, recipient lookup, anonymous `me` refused, `cashWalletCutover`. |
| API-READ-12 | `10-readonly-probes` | The websocket host delivers a `realtimePrice` subscription update. |
| API-READ-20/21 | `10-readonly-probes` | With an account: home screen data with balances, and the upgrade, card top-up, cashout rate, referrals, bridge and bank queries answer without a server fault. |

The feature-flag spec (`07-flags-bridge`) asserts `topupEnabled` is `false`
against the local stack (the launch baseline; `SMOKE_EXPECT_FLAGS_OFF=false`
for a flags-on stack). Against a deployed environment it only asserts a
boolean, since each environment sets its own flags.

Every request has a 20 second timeout (`SMOKE_REQUEST_TIMEOUT_MS`), so a
resolver that hangs fails the run instead of stalling it.

**Signed-in checks are optional.** Without a credential, the specs that need
an account are reported as skipped and only the public surface is checked.

The credential for a deployed environment is a **read-only API key**, not a
phone login:

```bash
export SMOKE_API_KEY=fk_...        # never on the command line, never in a file in this repo
yarn test:smoke:deployed prod
```

Mint it once per environment from the account the checks should look at (a
zero-balance account is best), with the read scopes only:

```graphql
mutation {
  apiKeyCreate(input: { name: "post-deploy smoke (read-only)", scopes: [read_user, read_wallet, read_transactions] }) {
    errors { message }
    apiKey { keyId apiKey scopes }   # apiKey is shown once
  }
}
```

Scopes are deny-by-default at the gateway (see `docs/api-keys/USAGE.md`), so
this key cannot send, create invoices, change settings or manage keys even if
it leaks, and it can be revoked without touching the account's login. With a
key the run sends no login either. In GitHub Actions the keys come from the
optional repository secrets `SMOKE_TEST_API_KEY` and `SMOKE_PROD_API_KEY`; on
the jumpbox, from `/root/.secrets/smoke-api-key-<env>`.

A phone login (`SMOKE_PHONE_A` + `SMOKE_CODE`, for an account under
`test_accounts`) still works and is what the mutating TEST tier below needs,
but it is a full-power credential: keep it out of CI.

**The full UAT tier on TEST.** The specs that write (username, invoices,
validation sends, bridge/cashout responses, and payments between two funded
accounts) only run against TEST or a local stack, and only when asked for:

```bash
SMOKE_READ_ONLY=false SMOKE_ALLOW_PAYMENTS=false \
SMOKE_PHONE_A=... SMOKE_PHONE_B=... SMOKE_CODE=... \
yarn test:smoke:deployed test
```

**When an app is ahead of the backend.** The mobile app sometimes ships
operations for a backend feature that is not deployed yet and does not send
them until the server advertises the feature. Those are listed, with the
reason, in `CONTRACT_IGNORE` in `config.ts`; they are printed in every run
rather than failing it. Remove an entry once its backend side is live.

The deployed checks are off against the local quickstart stack: its supergraph
file trails the API schema, so they would fail there for reasons that say
nothing about a release. `SMOKE_DEPLOYED_CHECKS=true` forces them on. All
variables are documented at the top of `config.ts`.

## Two tiers

The suite is tiered because the quickstart stack **mocks IBEX**; it can't
resolve wallet balances, create Lightning invoices, register device tokens, or
persist usernames, and its synthetic wallet ids don't satisfy the `WalletId`
scalar.

- **CI tier (default, `SMOKE_BACKEND_FULL=false`)**: everything reachable
  without a provisioned backend: API health, login/session, account+wallet
  identity, transaction-history shape, username-set (accepted), recipient
  non-resolution, payment-validation rejections, `globals.topupEnabled`, and
  that bridge/cashout resolvers respond structurally (no 5xx). This is what
  runs in CI against quickstart and catches the bulk of API-contract, auth,
  and resolver-crash regressions.
- **Full tier (`SMOKE_BACKEND_FULL=true`)**: balances, invoice creation,
  onchain address, default-wallet mutation, device-token registration,
  username resolution, and (with `SMOKE_DOCKER_HELPERS=true` /
  `SMOKE_ALLOW_PAYMENTS=true`) external funding and two-account payments. Run
  against TEST or any environment with a real IBEX backend.

## UAT matrix coverage

| UAT ID | Automated here | Notes |
|--------|----------------|-------|
Tier: **C** = CI (runs against quickstart mock), **F** = full backend only.

| UAT ID | Tier | Spec | Notes |
|--------|------|------|-------|
| SETUP-01 | C | `00-environment` | endpoint healthy, network echo |
| AUTH-01/02 | C | `01-auth-account` | login + session validity (API level) |
| AUTH-03 | C/F | `01-auth-account` | username set (C); recipient resolution (F) |
| AUTH-04 | C | `01-auth-account` | re-login, account/wallets unchanged |
| HOME-01 | C/F | `02-wallets-home` | wallet shape+default (C); balance numeric (F) |
| TX-00 | C | `02-wallets-home` | history shape clean |
| TX-01/02 | F | `05-payments-internal` | both directions, memo, status after a send |
| RECV-03/04/05 | F | `03-receive` | invoice create paths; expired-UI is manual |
| FUND-01/02 | F | `04-funding-external` | needs lnd-outside + real balances |
| EXT-01/02 | F | `04-funding-external` | needs lnd-outside; TEST external wallet is manual |
| EXT-03 | none | manual | LNURL hostname routing is env-specific |
| SEND-01/02 | F | `05-payments-internal` | intraledger both directions with memo |
| SEND-03 | C | `06-validation` | unknown username does not resolve |
| SEND-04/05 | C | `06-validation` | self-send, zero, too-high all rejected |
| CONTACT-01 | F | `05-payments-internal` | contacts populated after payment |
| WALLET-01 | F | `02-wallets-home` | default-wallet mutation (needs real WalletId) |
| WALLET-02/03 | none | manual | conversion UX + max-amount UI flow |
| ONCHAIN-01 | F | `02-wallets-home` | when a BTC wallet exists |
| ONCHAIN-02 | none | manual | below-min UX validation |
| BRIDGE-01 | C | `07-flags-bridge` | `globals.topupEnabled` matches flag state |
| BRIDGE-03/05 | C | `07-flags-bridge` | resolvers respond structurally (no 5xx); WebView/UI manual |
| BRIDGE-02/04 | none | manual | WebView + order/instruction UI |
| NOTIF-01 | F | `07-flags-bridge` | device-token registration; push delivery is manual |
| NOTIF-02/03 | none | manual | push arrival + deep links need devices |
| SCAN-00..03 | none | manual | camera/permissions need devices |
| SETTINGS-*, MAP, REPORT, CHAT | none | manual | device UI |
| WIDGET-01, WATCH-01 | none | manual | iOS platform extensions |

Roughly **14 rows run in CI** (quickstart mock) and **~10 more in the full
tier** against a real backend; the remainder are device-bound UI/UX rows that
stay manual. The CI tier is deliberately the crash/contract/auth/flag safety
net; the full tier is the money-movement confidence you point at TEST.

## Design notes

- Specs are ordered (`00-` … `07-`) and mirror the UAT phase plan; later
  phases depend on backend state created earlier (accounts, funding), not on
  in-process state; every spec re-logs-in with the same deterministic phones.
- Quickstart logins use `UNSECURE_DEFAULT_LOGIN_CODE=000000`; deployed
  environments must list the smoke phones under `test_accounts` in config.
- Money movement is opt-out (`SMOKE_ALLOW_PAYMENTS=false`) for shared
  environments and always off in read-only mode; docker funding is opt-in
  (`SMOKE_DOCKER_HELPERS=true`).
- A gated spec shows up as skipped in the jest output, never as passed, so the
  summary line tells you how much of the suite actually ran.
