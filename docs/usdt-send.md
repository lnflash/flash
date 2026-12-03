# Outbound USDT (Ethereum ERC-20) — USDT Send

Status (2026-12-01): **live sending is fail-closed**. A private simulation runs
through the same service boundary for the app and for tests. The UI contract is
kept by the Send lane in `orders/send-contract.md` (outside this repo).

## Shape

| Layer | File | Role |
|---|---|---|
| domain | `src/domain/usdt-send` | micro-USDT parsing, EIP-55 address check (inline Keccak-256), IBEX crypto-send status mapping |
| app | `src/app/usdt-send/send.ts` | capability → quote → submit → status; idempotency and state machine; ports for store, provider, wallet, limiter |
| services | `src/services/usdt-send/store.ts` | Mongo: `UsdtSendQuote`, `UsdtSend`; unique `(accountId, idempotencyKey)` and unique `quoteId`; serialized simulated balance reservations |
| services | `src/services/usdt-send/ibex-provider.ts` | live IBEX adapter: capability `PROVIDER_CONTRACT_UNVERIFIED`, no quote, no submit; read-back only |
| services | `src/services/usdt-send/simulated-provider.ts` | private test fixture; moves no funds; outcome chosen by the amount's cents |
| services | `src/services/usdt-send/index.ts` | env gating and wiring |
| graphql | `src/graphql/public/usdt-send` | authed root fields `usdtSendCapability`, `usdtSend`, `usdtSends`, `usdtSendQuoteCreate`, `usdtSendSubmit` (API keys: BLOCKED) |

Configuration (env only):

- `USDT_SEND_MODE`: `off` (default) | `simulated` | `live`
- `USDT_SEND_SIMULATION_ACCOUNTS`: comma-separated account ids; only these see the simulation
- Simulation requires an explicit `regtest`, `testnet` or `signet` network. The shared Flash TEST API currently runs with `NETWORK=mainnet` and therefore refuses simulation.
- `live` selects the fail-closed IBEX adapter.

## Money rules

1. One approval is one transfer. The client sends an idempotency key that it
   generates once per approval. `(account, key)` and `quoteId` are both unique
   indexes. A repeat, a reopen, a second key for the same quote, or concurrent
   taps all return the one send.
2. The send is stored `SUBMITTING` before the provider is called. The provider's
   submit is called at most once per send, and nothing calls it again. The initial write requests journaled majority acknowledgement before dispatch.
3. Outcomes:
   - a quote that expires while its durable reservation is being written gives `FAILED` (`QUOTE_EXPIRED`) without calling the provider;
   - an explicit refusal gives `FAILED` (`PROVIDER_REJECTED`);
   - an acceptance gives `PENDING` or `COMPLETED`, according to the provider status;
   - a timeout, a thrown error or an unreadable answer gives `UNCERTAIN`;
   - `SUBMITTING` older than 60 s gives `UNCERTAIN`.
4. `UNCERTAIN` and `PENDING` change only when the provider positively reports
   this exact transfer. "Not found" never fails a send.
5. The quote's exact amount, fee and total are copied onto the send. Expired
   quotes (120 s) are refused before any provider call.
6. Simulated and live records never mix. Each mode reads and lists only its own.
7. The simulated store assigns each debit the next per-account sequence under a unique
   index. A competing insert rechecks the balance. All older simulated records without
   a sequence still count toward spend, including pending and uncertain totals. A
   definitive failure frees funds. This reservation covers the simulated ledger only.
8. A submit-time infrastructure error can occur after acceptance. Keep the original
   approval and check its status. A temporary service error makes no claim about whether
   funds moved.

## Provider evidence (IBEX Hub), checked 2026-12-01

Primary sources:

- https://docs.poweredbyibex.io/crypto-send.md
- https://docs.poweredbyibex.io/api/cryptosend (OpenAPI 3.1.1, IBEXHUB API version 0.0.1)
- https://docs.poweredbyibex.io/api/transactions and https://docs.poweredbyibex.io/api/~schemas
- https://docs.poweredbyibex.io/postman (the official collection)
- https://docs.poweredbyibex.io/transactions.md
- https://docs.poweredbyibex.io/webhooks/transactions.md
- https://docs.poweredbyibex.io/webhooks/presentation.md
- https://docs.poweredbyibex.io/sandbox-vs-production.md

`https://docs.poweredbyibex.io/reference/welcome` (the ibex-client README link) and
`/openapi` return 404. The OpenAPI bundled in `ibex-client@3.3.0`
(`dist/.api/apis/sing-in/openapi.json`, "Sandbox hub") has **no** crypto-send paths. The official reference site separately serves the full API schema in its documentation assets.
The client adds them by hand (`rawFetch`).

What is documented:

- Flow: `GET /crypto/send/options` → `GET /crypto/send/requirements?network&currency-id`
  → `POST /crypto/send/infos` → `GET /crypto/send/infos/{id}/fee` ("estimated network
  fee") → `POST /accounts/{id}/crypto/send` → `Transactions` webhook.
- Send body (reference): `{ "cryptoSendInfosId": uuid, "amount": number }` with the
  description "The amount to send minimum 0.01". The 200 response is
  `{ transaction: Transaction }`.
- Transaction type `10` "Crypto Send" (`9` Crypto Receive). This matches the comment in
  `get-transactions-for-wallet.ts` ("per GET /v2/transaction-types/all").
- Status lifecycle: `prepared → pending → completed → refunded`, `↘ failed`. "Only
  completed, failed, and refunded are terminal". `refunded` is "only reachable for
  Withdrawals". The crypto-send guide says "pending → completed or failed".
- The webhook for a send carries `crypto.networkTransactionId` and `sendInfo.id`. It fires
  "on every status change, including the initial pending". Delivery is "at-most-once";
  the body is a trigger only, so re-fetch the transaction.
- The current `GET /transactions/{id}` returns a flat Transaction with status. The older
  SDK resource and the distinct v2 details document do not provide this contract.
  The reader requires the recorded transaction ID, account/wallet ID, currency 29,
  type 10, exact amount, and a recognized status. It refuses excess decimal precision
  and webhook-shaped responses. The direct response has no network hash.
- The official Postman example matches the OpenAPI send body. It gives no duplicate
  guarantee, fee cap, or search by transfer reference.
- Transaction fields `networkFee` ("Network/miner fee, where applicable") and
  `onChainSendFee` (no description).

Status mapping implemented (`readIbexCryptoSend`):

| IBEX type-10 `status` | Flash |
|---|---|
| `prepared`, `pending` | `PENDING` |
| `completed` | `COMPLETED` (means the provider reports it complete; not a claim of N on-chain confirmations; `txHash` may be absent) |
| `failed` | `FAILED` (`PROVIDER_FAILED`) |
| `refunded`, anything else, wrong id/type/account/currency/amount | refused: read-back "unavailable", send unchanged, reported |

## Provider gap: why live stays off

| # | Needed for a safe user send | What IBEX documents | Consequence |
|---|---|---|---|
| G1 | An exact fee and total before approval | `/crypto/send/infos/{id}/fee` is an "estimated network fee". Its documented 200 body is `CryptoSendInfo` (`currencyId, data, id, name, network`) with **no fee field**. Whether the fee is added to `amount` or taken from it, and in which currency, is not stated. | Flash cannot show an exact fee and the total that will be debited. |
| G2 | Idempotent submission | No idempotency key, client reference or external id on `POST /accounts/{id}/crypto/send`. Behaviour on a duplicate POST is not documented. | A retry after a timeout could create a second transfer. Flash can only refuse to retry. |
| G3 | Finding a send whose submit answer was lost | Lookups are by transaction id. The webhook carries `sendInfo.id`, but it is at-most-once. The published Transaction model and list filters have no send-info or client-reference field. | An `UNCERTAIN` send may be unresolvable without ops. A signed webhook can correlate a known send-info when it arrives. Webhook management covers subscriptions and exposes no event history. |
| G4 | A safe end-to-end test | The sandbox is "a replica of production". No Ethereum testnet for crypto send is documented. Sandbox send limits mention only on-chain and Lightning. | No provider-test transfer is possible without risking real USDT. |
| G5 | One consistent contract | The guide's send body is `{ "sendInfoId" }`; the reference body is `{ cryptoSendInfosId, amount }`. The send-info create body also differs between the two. Hosts differ (`api.ibexhub.com`, `api-sandbox.poweredbyibex.io`, `ibexhub-api.sandbox.poweredbyibex.io`). The minimum is 1 (guide) or 0.01 (reference). | The reference and Postman agree on the wire fields. Recipient amount, minimum, fee and execution semantics still require proof. |

Existing Flash use for comparison: Bridge withdrawal (`services/bridge/index.ts`,
`initiateWithdrawal`) calls the same three endpoints. It guesses the response
across eight fields (`ibexPayoutIdFromSendResponse`, `ibexTxHashFromSendResponse`),
has no idempotency on the IBEX leg and is outside the send guard
(`docs/send-guard.md`).

### To turn live on (owner direction required)

1. IBEX confirms the following in writing:
   - a binding fee (G1);
   - an idempotency key, or duplicate-safe semantics keyed on `cryptoSendInfosId` (G2);
   - a lookup by send-info (G3);
   - a testnet or other zero-value test path (G4);
   - the canonical body (G5).
2. Implement `quoteFee` and `submit` in `ibex-provider.ts`:
   - one send-info per Flash send, named with the send id;
   - the amount as a decimal of the confirmed charge model;
   - classify a refusal as final only when the provider explicitly guarantees it did not execute. A generic 4xx, timeout, duplicate, lost acknowledgement, or 5xx needs reconciliation;
   - use a provider-enforced maximum debit or binding quote, an atomic spendable-funds reservation across every debit path, and authoritative recovery by client reference.
3. Route `Transactions` type-10 webhooks to `refresh` by `sendInfo.id`.
4. Apply `authorizeSend` (attempt budget and withdrawal limit) to live submits.
5. Prove the flow with a provider-test transfer.

## Live TEST pilot (`USDT_SEND_MODE=test-pilot`)

A restricted, private pilot built around the gaps above rather than through them.
Code: `src/app/usdt-send/live-send.ts` (state machine), `src/domain/usdt-send/live.ts`
(pricing, evidence readers, gates), `src/services/usdt-send/live-config.ts` (env),
`ibex-live-adapter.ts` (IBEX calls), `store.ts` (`mongoLiveUsdtSendStore`), and the
type-10 branch of `routes/hub-transactions.ts`. `off`, `simulated` and `live` behave
exactly as before; production default is `off`.

**Read-only quote (2026-12-02).** This is the only stage that can run today.
- The runtime identity is the process's own IBEX environment (`IbexConfig.environment`). It is read once and passed to the resolver.
- Only `sandbox` resolves. The TEST cluster runs `NETWORK=mainnet`, so `NETWORK` is not a gate. `production` never resolves, whatever env says.
- Quote-only needs the exact accounts, wallets and destinations, plus the margin and caps. It needs no clearing account, float or approvals; those are ignored even if set.
- Fee call: `GET /crypto/send/infos/{id}/fee?amount=<decimal USDT>` (`amount=1` for 1 USDT).
- The reply's bytes are hashed (SHA-256). `feeAmount` is kept exactly as written, read from the JSON source text, so `0.16776600000000003` stays as it is. `currencyId` must be exactly the number 29.
- F = ceil_cent(estimate + margin), computed exactly, with one upward rounding. Example: 1 USDT with the recorded reply and a 0.25 margin gives F 0.42 and T 1.42.
- The quote stores its stage, the exact text, the micro ceiling, the currency, the hash and the body.
- A quote priced while funding is locked is a preview. It has no approval digest, and no later stage can submit it.

E2 is open in code on this evidence. The other gates stay closed: E1, E3–E5, E6 (debit cap before execution) and E7 (recipient proof). `FUNDED_STAGE_APPROVAL` is also null. A `funded` stage therefore starts read-only, and the startup log line `live_pilot.startup` lists what is missing.

**Customer reads move no money.** `get`, `getByQuote`, `list` and a repeated submit return the stored record. They make no provider call and no write. Funded progress belongs to `advance`, driven by the worker below, and to signed webhook reconciliation.

**Advance worker** (`src/app/usdt-send/live-worker.ts`, process `lib/servers/usdt-send-live-worker.js`, same convention as the POS live update worker).
- It exists only when the pilot can move money (`usdtSendLiveWorkerFor`). Off, quote-only, a funded stage with closed code gates or no executive approval, and any non-sandbox IBEX environment: the process logs why, opens no connection and exits 0. No background provider call.
- Each pass leases up to 10 open live sends (`live.lease`, 5 min), least recently checked first, at most once per 30 s each, and works them one at a time. Leases are released after each send, and freed on a stop between sends.
- A crashed worker's lease lapses and another worker continues. The lease only spreads work: every pay and the one crypto send are guarded by their own compare-and-set, so a restart never repeats one.
- `USDT_SEND_LIVE_KILL`: reads and reconciliation continue; no dispatch, and no refund invoice is minted or paid until the switch is cleared. A refund already paid is still settled from reads.

**Pre-pay invoice re-read (F8).** Before the one pay call of a collection or refund, Flash re-reads the fixed invoice it minted: the issuer's invoice transaction, by the id the mint answered (this id, the issuer account, receive type, USDT, exactly T, this hash and bolt11, OPEN), and `invoiceFromHash` (this hash and exact bolt11, OPEN, at least 30 s before expiry). Any mismatch or failed read pays nothing (collection: FAILED `COLLECT_NOT_STARTED`; refund: waits, flagged unless transient). The evidence hash goes onto the pay claim. This checks what is about to be paid. It does not bound what IBEX debits: Pay Invoice V2 takes no maximum, and a fee estimate is not binding. E6 stays closed until a binding collection mechanism is confirmed.

**Lost dispatch reply (UNCERTAIN, no provider id).** At most every 5 minutes, the worker lists the clearing account (2 pages of 50; the list has no send-info or status) and keeps rows of type 10, USDT, exactly A, created no earlier than 5 minutes before the dispatch began. These rows are hints only. Up to 4 are read directly (`GET /transactions/{id}`, the read-back's checks), and one is adopted only if that read names this send's own send-info (unique per quote) and, where named, the approved address, and no other candidate does. Adoption goes through the same compare-and-set as a webhook, so polling and webhooks converge on one provider id (also unique by index); a webhook naming a different transaction is refused and flagged `transaction_conflict`. When nothing can be identified, the send stays UNCERTAIN with `live.recovery` (reason, rows, candidates, attempts) and `live.followUp` `dispatch_unresolved:<reason>` or `dispatch_recovery_conflict:<reason>`. It is never resent, and never refunded on absence, a coincidental amount and date, or a listed row. IBEX documents no send-info on the Transaction model, so until a direct read is shown to name it, a lost reply resolves only by a signed webhook or an operator.

**Open-transfer lock.** `live.openLock` = sha256(account, wallet, address, amount). Fee, quote, key and nonce are left out.
- It is set at insert and protected by a unique partial index.
- Only a confirmed terminal transition (COMPLETED with recipient proof, FAILED with nothing moved, REFUNDED) clears it.
- A matching submit from any device or fresh quote answers `TRANSFER_IN_PROGRESS` until then.

**Finality and refunds.**
- COMPLETED needs this send-info, the approved address where named, and an Ethereum transaction hash. They come from the read-back or a signed webhook for that exact transaction; the hash is stored as `txHash`. Without them the send stays PENDING with `live.followUp`.
- A refund needs two verified `failed` reads, at least 10 minutes apart, and no chain hash from any source. A failed read carrying a chain hash goes to UNCERTAIN with follow-up `failed_with_chain_activity`.

**Public status.** The enum now includes REFUNDED. COLLECTING, COLLECTED and DISPATCHING show as SUBMITTING. REFUNDING shows as PENDING with `failureReason` REFUND_PENDING. REFUNDED shows as REFUNDED and keeps why the transfer failed.

**Flow (funded, locked).** Quote: one IBEX send-info per quote (`flash-usdt-send-<quoteId>`), IBEX's fee
estimate read from it, fee F = estimate + TEST margin rounded up to a whole cent, total
T = A + F. Submit: the customer's USDT wallet pays one fixed invoice of exactly T minted
on the dedicated clearing account (marked `usdt-send` before paying); COLLECTED only when
the invoice is settled, the customer's debit is exactly T with an explicit zero fee and
the clearing credit is exactly T; then one crypto send of exactly A from the clearing
account to that send-info. COMPLETED only on a read-back of the clearing account's type-10
USDT transaction for A with recipient proof; the actual fee and F's variance are
recorded. Two verified `failed` read-backs with no chain activity are the only path to a
refund: one invoice of T on the customer's wallet paid from clearing, REFUNDED only when
that credit is confirmed.

**Never.** A second pay or send for one send; a refund from UNCERTAIN, "not found" or
`refunded`; a cap enforced after a debit (the daily cap is reserved before collection).

**Gates.** Funded sends need the `funded` stage **and** all code-level evidence gates in
`LIVE_EVIDENCE` (E1–E7; configuration cannot open them) **and** the executive approval
recorded in code (`FUNDED_STAGE_APPROVAL`) **and** the owner's approval of the exact
transfer: `liveApprovalDigest(account, wallet, address, A, T, clearing)` listed in
`USDT_SEND_LIVE_APPROVED_DIGESTS`, usable once (unique index). The `quote-only` stage
quotes without moving money (`live_pilot.live_quote` logs the terms and fee evidence).
`IBEX_FEE_ESTIMATE_CONTRACT` is `{feeAmount, currencyId 29}` (E2);
`IBEX_SEND_FEE_CONTRACT` stays `null` until E1. An unrecognized fee body is refused with
FEE_QUOTE_UNAVAILABLE and logged with its SHA-256 (`live_pilot.fee_estimate_unrecognized`).

**Configuration.** See the header of `live-config.ts`. Refused unless the IBEX
environment is `sandbox` and `USDT_SEND_LIVE_ENVIRONMENT=test`. Every allowlist, cap and
the margin are required; funded also needs the clearing account and float. Ceilings:
100 USDT per send and 500 USDT per day.
`USDT_SEND_LIVE_KILL=1` stops new quotes, sends and dispatches, and holds refunds not yet paid (reads continue).

**Open.**
- Deploying the worker process (chart outside this repo).
- Whether a direct transaction read names the send-info (needed for recovery without a webhook).
- An operator path for flagged follow-ups.
- The approval model (F5: a maximum total and a one-time approval id).
- A binding collection mechanism (gate E6); the pre-pay re-read is in place.
- Webhook side effects on clearing invoices (F9).
- Activity mapping of the collect and refund rows (WO-6).
- Mongo-backed integration tests of `mongoLiveUsdtSendStore`, including the `live.openLock` index.

## Production rollout

Production starts with new sends disabled. The production IBEX identity and the explicit production policy must agree. Start in private quote mode for the named account and verified Ethereum destination. The quote shows the net USDT, fee, gross debit and expiry. A private quote cannot move money.

The pilot permits one 1.00 USDT send. Bind the approved gross total and its digest to the sender, wallet, destination and dedicated clearing account. A ceiling alone is insufficient. If a fresh quote differs from the approved price, obtain a new approval before proceeding.

To enable general admission, reference the completed pilot send and its independently posted receive transaction in the production policy. The service verifies the sender’s own receiving wallet, clearing account, finalized transfer and matching credit. Customer gross debits are capped at 5 USDT per UTC day per account. Flash charges the provider estimate plus 0.01 USDT, rounded upward to a cent, and covers fee overruns.

To pause, disable new admissions or use the production kill switch. Keep the clearing account reference, settlement worker, authenticated webhook and Ethereum observer configured until open sends settle. These continue to record evidence and reconcile existing legs. Recovery-only operation cannot initiate a new debit, payout or refund.
