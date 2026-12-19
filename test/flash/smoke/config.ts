// Environment-driven configuration so the same suite targets any deployment.
//
//   SMOKE_ENDPOINT        GraphQL URL (default: local quickstart via oathkeeper)
//   SMOKE_PHONE_A/B       test account phones (must be in test_accounts, or the
//                         env must run with UNSECURE_DEFAULT_LOGIN_CODE). The
//                         quickstart defaults apply to a local endpoint only:
//                         against a deployed endpoint, specs that need an
//                         account skip unless a phone and SMOKE_CODE are set.
//   SMOKE_CODE            OTP for both accounts (default 000000 = quickstart)
//   SMOKE_API_KEY         a Flash API key (fk_...) for the signed-in specs,
//                         instead of a phone and code. The preferred way to
//                         cover a deployed environment: mint it with the
//                         read scopes only (read_user, read_wallet,
//                         read_transactions) and it cannot move money or
//                         change anything even if it leaks, and the run sends
//                         no login at all. Takes precedence over the phone.
//   SMOKE_READ_ONLY       never execute a mutation other than login. Default
//                         ON for every non-local endpoint, and it cannot be
//                         turned off for a production host. Set to "false" to
//                         run the mutating specs against TEST.
//   SMOKE_EXPECT_FLAGS_OFF assert bridge/topup/cashout are disabled (launch
//                         baseline). Default on for the local stack only: a
//                         deployed environment sets its own flags, so there
//                         the flag is just checked to resolve to a boolean.
//   SMOKE_ALLOW_PAYMENTS  run money-movement specs (intraledger sends). Always
//                         off in read-only mode.
//   SMOKE_DOCKER_HELPERS  allow docker-exec funding via the quickstart
//                         bitcoind/lnd-outside containers (local/CI only).
//   SMOKE_BACKEND_FULL    the target has a fully-provisioned backend (real IBEX
//                         wallets, invoice creation, device tokens). Off by
//                         default because the quickstart stack mocks IBEX and
//                         cannot resolve balances / create invoices — those
//                         specs then skip. Set true against TEST/PROD-like
//                         environments to exercise money-movement + provisioning.
//
// Deployed-API checks (08-schema, 09-client-contract, 10-readonly-probes).
// On by default against a deployed endpoint, off against the local stack:
//
//   SMOKE_DEPLOYED_CHECKS  force the deployed-API checks on or off
//   SMOKE_EXPECTED_SCHEMA  file path or https URL of the SDL the target is
//                          expected to serve (default: this checkout's
//                          src/graphql/public/schema.graphql)
//   SMOKE_SCHEMA_STRICT    also fail when the target serves MORE than the
//                          expected schema (default: additions are only logged)
//   SMOKE_MOBILE_OPERATIONS comma-separated mobile operation documents that
//                          MUST be valid against the target: file paths,
//                          https URLs, or the word "released" for the store
//                          build the target itself advertises in
//                          mobileVersions (default: released)
//   SMOKE_MOBILE_OPERATIONS_NEXT same, for unreleased app code (default:
//                          lnflash/flash-mobile main). Violations here are
//                          printed as a warning and do not fail the run,
//                          because a merge in the app repo must not turn a
//                          healthy backend deploy red. SMOKE_CONTRACT_STRICT=
//                          true makes them fail.
//   SMOKE_CONTRACT_IGNORE  comma-separated substrings; a contract violation
//                          containing one is logged instead of failing. For
//                          operations an app ships ahead of the backend and
//                          guards itself (default: see CONTRACT_IGNORE below)
//   SMOKE_POS_OPERATIONS   comma-separated file paths or https URLs of the POS
//                          gql sources (default: lnflash/flash-pos main)
//   SMOKE_WS_ENDPOINT      websocket URL (default: derived from the endpoint,
//                          api.<domain> -> wss://ws.<domain>/graphql)
//   SMOKE_KNOWN_USERNAME   a username that exists in the target, to probe the
//                          recipient lookup the POS depends on

const bool = (v: string | undefined, dflt: boolean): boolean =>
  v === undefined || v === "" ? dflt : v !== "false" && v !== "0"

const list = (v: string | undefined, dflt: string[]): string[] =>
  v
    ? v
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : dflt

// Hosts where a write is never acceptable, whatever the environment says.
const PRODUCTION_HOSTS = ["api.flashapp.me"]
const LOCAL_HOSTS = ["localhost", "127.0.0.1", "0.0.0.0", "::1", "[::1]"]

// A developer stack is reached by loopback, by a private address, or by a
// bare compose/docker name; a deployed environment always has a public FQDN.
const isLocalHost = (hostname: string): boolean =>
  LOCAL_HOSTS.includes(hostname) ||
  !hostname.includes(".") ||
  hostname.endsWith(".internal") ||
  hostname.endsWith(".local") ||
  /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|127\.)/.test(hostname)

// Unique-per-run suffix so username registration never collides across runs
// against a persistent environment. Pinned in globalSetup so every spec file
// derives the same value.
const runId = process.env.SMOKE_RUN_ID || "local"

const endpoint = process.env.SMOKE_ENDPOINT || "http://localhost:4002/graphql"
const endpointUrl = new URL(endpoint)
const isLocal = isLocalHost(endpointUrl.hostname)
const isProduction = PRODUCTION_HOSTS.includes(endpointUrl.hostname)

const readOnly = bool(process.env.SMOKE_READ_ONLY, !isLocal)
if (isProduction && !readOnly) {
  throw new Error(
    `SMOKE_READ_ONLY=false is refused for the production host ${endpointUrl.hostname}: ` +
      `the smoke suite never writes to production`,
  )
}

// Deployed environments publish the websocket server beside the API host.
const deriveWsEndpoint = (): string | undefined => {
  if (isLocal || !endpointUrl.hostname.startsWith("api.")) return undefined
  return `wss://ws.${endpointUrl.hostname.slice("api.".length)}/graphql`
}

const apiKey = (process.env.SMOKE_API_KEY || "").trim()
if (apiKey && !apiKey.startsWith("fk_")) {
  throw new Error("SMOKE_API_KEY does not look like a Flash API key (fk_...)")
}
const code = process.env.SMOKE_CODE || (isLocal ? "000000" : "")
const phoneA = process.env.SMOKE_PHONE_A || (isLocal ? "+16505550001" : "")
const phoneB = process.env.SMOKE_PHONE_B || (isLocal ? "+16505550002" : "")

const RAW = "https://raw.githubusercontent.com/lnflash"

// Operations the mobile app ships before the backend has them, and does not
// send until the server advertises the field:
//   - USDT Send (backend: flash#563). The app probes the schema for
//     usdtSendCapability first (app/screens/usdt-send/server-support.ts).
// Remove an entry once its backend side is deployed everywhere.
const CONTRACT_IGNORE = ["usdtSend", "UsdtSend"]

export const SMOKE = {
  endpoint,
  isLocal,
  isProduction,
  readOnly,
  phoneA,
  phoneB,
  code,
  // An account to log in as. Deployed targets have no default: without one the
  // account specs skip and only the unauthenticated surface is checked.
  apiKey,
  hasAccountA: Boolean(apiKey || (phoneA && code)),
  // An API key stands for one account; two-account specs need phones.
  hasAccountB: Boolean(!apiKey && phoneB && code),
  expectFlagsOff: bool(process.env.SMOKE_EXPECT_FLAGS_OFF, isLocal),
  allowPayments: bool(process.env.SMOKE_ALLOW_PAYMENTS, true) && !readOnly,
  dockerHelpers: bool(process.env.SMOKE_DOCKER_HELPERS, false) && !readOnly,
  backendFull: bool(process.env.SMOKE_BACKEND_FULL, false),
  composeProject: process.env.COMPOSE_PROJECT_NAME || "quickstart",
  usernameA: process.env.SMOKE_USERNAME_A || `smoke_a_${runId}`,
  usernameB: process.env.SMOKE_USERNAME_B || `smoke_b_${runId}`,

  deployedChecks: bool(process.env.SMOKE_DEPLOYED_CHECKS, !isLocal),
  expectedSchema:
    process.env.SMOKE_EXPECTED_SCHEMA || "src/graphql/public/schema.graphql",
  schemaStrict: bool(process.env.SMOKE_SCHEMA_STRICT, false),
  mobileOperations: list(process.env.SMOKE_MOBILE_OPERATIONS, ["released"]),
  mobileOperationsNext: list(process.env.SMOKE_MOBILE_OPERATIONS_NEXT, [
    `${RAW}/flash-mobile/main/app/graphql/generated.gql`,
  ]),
  contractStrict: bool(process.env.SMOKE_CONTRACT_STRICT, false),
  contractIgnore: list(process.env.SMOKE_CONTRACT_IGNORE, CONTRACT_IGNORE),
  posOperations: list(process.env.SMOKE_POS_OPERATIONS, [
    `${RAW}/flash-pos/main/src/graphql/queries.ts`,
    `${RAW}/flash-pos/main/src/graphql/mutations.ts`,
    `${RAW}/flash-pos/main/src/graphql/subscriptions.ts`,
  ]),
  wsEndpoint: process.env.SMOKE_WS_ENDPOINT || deriveWsEndpoint(),
  knownUsername: process.env.SMOKE_KNOWN_USERNAME || "",
}

// Spec gates. A skipped block is reported as skipped by jest, so a run that
// checked less than expected is visible in the output.
const gate = (on: boolean) => (on ? describe : describe.skip)

export const describeWithAccountA = gate(SMOKE.hasAccountA)
// Mutating specs: need an account and a target we are allowed to write to.
export const describeWritable = gate(SMOKE.hasAccountA && !SMOKE.readOnly)
export const describeDeployed = gate(SMOKE.deployedChecks)
export const itWritable = SMOKE.readOnly ? it.skip : it
