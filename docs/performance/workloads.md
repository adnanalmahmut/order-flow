# OrderFlow Benchmark Workloads

This document defines the isolated k6 workload catalog, dataset profiles, execution rules, and database invariant checks implemented in [infra/performance/](../../infra/performance/README.md).

## 1. Execution & Isolation Rules

- **Opt-in & Fail-Closed Guards:** All workload runners require `ORDERFLOW_PERF_ENV=isolated` (and `ORDERFLOW_PERF_ALLOW_DESTRUCTIVE=true` for database/Redis reset and seeding). Targets are restricted to loopback hosts, `order_flow_perf*` databases carrying comment marker `orderflow:perf:isolated:v1`, non-dev ports (`55432` Postgres, `56379` Redis, `4100` Nginx LB, `4195` payment simulator), and isolated BullMQ prefix `orderflow_perf_q`.
- **Compiled Runtimes:** Measurements target compiled NestJS API and worker runtimes running against PostgreSQL 17, Redis 8, and the simulated payment provider.
- **Metrics & Labels:** Route labels use normalized templates (for example `POST /api/v1/checkouts`). Telemetry separates warmup vs measurement phases via `k6/execution`: HTTP requests/s (`orderflow_http_requests_total`), workflows/s (`orderflow_workflow_iterations_total`), started runs (`orderflow_workflow_started_total`), created checkouts (`orderflow_checkout_success_total`), confirmed purchases (`orderflow_purchase_confirmed_total`), expected business conflicts (`orderflow_business_conflicts_total`), HTTP 429 (`orderflow_rate_limited_total`), unexpected failures (`orderflow_unexpected_failures_total`), workflow errors (`orderflow_workflow_errors_total`), and phase-separated warmup/measure dropped iterations.
- **Response & Confirmation Verification:** Purchase workflows check required response identifiers (`quoteToken`, `checkout.id`, `payment.id`) on every step, poll `202` pending payments until they become capturable or reach a terminal state, and never count a checkout as a confirmed purchase until `status === 'confirmed'` and payment capture are verified.
- **Campaign Acceptance:** Verification campaigns require every mandatory summary and acceptance check to pass (`orderflow_workflow_errors_total == 0`, unexpected failures `== 0`, and database invariants passed), exiting non-zero if any mandatory check fails. Stress checks require all six exact `(scenario, rate)` pairs without duplicates or mismatches, and spike checks verify measured `baseline`, `peak`, and `recovery` phase metrics (throughput, failure rate, and p50/p95 latency recovery).
- **Control Traffic Separation:** Pre-run authentication (`batchSignIn` in `setup()`), fixture seeding, and simulator `/control/*` calls are tagged outside `traffic_class=app` / `phase=measure` and never routed through public application endpoints.

## 2. Dataset Profiles

Defined in [datasets.mjs](../../infra/performance/fixtures/datasets.mjs) and seeded deterministically with Mulberry32 (`PERF_SEED=20261202` by default):

| Dataset | Stores | Categories | Regular Products | Customers | Historical Checkouts | Flash-Sale Stock | Primary Purpose |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `smoke` | 3 | 4 | 18 (+1 flash) | 20 | 10 | 100 | Fast CI / stack verification & duplicate-event setup |
| `standard` | 12 | 12 | 240 (+1 flash) | 250 | 500 | 100 | Baseline throughput & latency sweeps |
| `large-catalog` | 50 | 30 | 10,000 (+1 flash) | 500 | 15,000 | 100 | Query-plan & large-table profiling |
| `flash-sale` | 2 | 2 | 10 (+1 flash) | 1,050 | 0 | 100 | 1,000-customer contention against 100 units |

## 3. Workload Catalog (15 Scenarios)

All scenario scripts live under [infra/performance/k6/scenarios/](../../infra/performance/k6/scenarios/smoke.js).

| # | Workload | Executor | Traffic / Workflow Mix | Dataset | Invariants Checked |
| --- | --- | --- | --- | --- | --- |
| 1 | `smoke` | `per-vu-iterations` (2 VUs x 2 iters) | End-to-end smoke check covering public reads, merchant reads, cart, quote, checkout, payment confirmation, and order reads | `smoke` | Confirmed purchase + SQL invariants |
| 2 | `rate-limit-policy` | `per-vu-iterations` (1 VU x 1 iter) | Burst of `GET /api/v1/products` under normal limiter (`THROTTLE_LIMIT=100/60s`) verifying HTTP `200` followed by `429` | `smoke` | HTTP `429` enforcement |
| 3 | `public-browse` | `constant-arrival-rate` (10s warmup + 25–30s measure) | 20% `GET /api/v1/stores`, 15% `GET /api/v1/stores/:slug`, 10% `GET /api/v1/categories`, 25% `GET /api/v1/products`, 15% `GET /api/v1/products/:id`, 15% `GET /api/v1/stores/:slug/products` | `standard` | HTTP 200 & JSON payload checks |
| 4 | `catalog-search` | `constant-arrival-rate` (10s warmup + 25s measure) | 1/3 category filter + 2-page cursor pagination, 1/3 full-text `search` + up to 3-page cursor pagination, 1/3 store-scoped search | `standard` | HTTP 200 on every page |
| 5 | `authenticated-reads` | `constant-arrival-rate` (10s warmup + 25s measure) | 50% customer (`GET /api/v1/cart`, `GET /api/v1/checkouts`, `GET /api/v1/checkouts/:checkoutId`), 50% merchant (`GET /api/v1/organizations/:organizationId/{store,inventory,orders}`) | `standard` | HTTP 200 with pre-authenticated Better Auth session cookies |
| 6 | `cart-and-quote` | `constant-arrival-rate` (10s warmup + 25s measure) | `PUT /api/v1/cart/items/:productId` -> `GET /api/v1/cart` -> `POST /api/v1/checkout/quote` -> `DELETE /api/v1/cart/items` | `standard` | Eligible quote token generated |
| 7 | `single-store-checkout` | `constant-arrival-rate` (10s warmup + 25–30s measure) | `PUT cart item` -> `POST quote` -> `POST /api/v1/checkouts` (with `Idempotency-Key`) -> `GET /api/v1/checkouts/:checkoutId` | `standard` | Post-run backlog drain + SQL invariants |
| 8 | `multi-store-checkout` | `constant-arrival-rate` (10s warmup + 25s measure) | 2 distinct-store `PUT cart item` -> `POST quote` -> `POST /api/v1/checkouts` asserting `storeOrders.length === 2` | `standard` | Lock ordering, multi-store split + SQL invariants |
| 9 | `full-purchase` | `constant-arrival-rate` (10s warmup + 25s measure) | Cart -> Quote -> Checkout -> `POST /api/v1/checkouts/:id/payment` (polling `202` if pending) -> simulator `/control/intents/capture-by-correlation` -> poll `GET /api/v1/checkouts/:id` until `confirmed` | `standard` | Payment capture + worker outbox reconciliation + SQL invariants |
| 10 | `idempotency-replay` | `per-vu-iterations` (20 VUs x 2 iters) | VUs 1–10 race concurrently across 5 shared `(customer, idempotencyKey, quoteToken)` keys and record response IDs across VUs (`replay.mjs` verifies one unique `checkoutId` per key against DB); VUs 11–20 replay with mismatched `quoteToken` (asserting 409 `CHECKOUT_IDEMPOTENCY_CONFLICT`) | `standard` | Cross-VU checkout ID parity + SQL invariants |
| 11 | `flash-sale` | `shared-iterations` (1,000 iters across 50 VUs) | Pre-authenticated/carted/quoted 1,000 customers race `POST /api/v1/checkouts` for 100 units, followed by post-contention invariants and a separate 100-winner payment/capture confirmation phase | `flash-sale` | `<=100` & `==100` reservations, 900 expected `CHECKOUT_INSUFFICIENT_STOCK`, 0 negative stock, 100 confirmed consumptions |
| 12 | `duplicate-provider-events` | `shared-iterations` (60 iters across 10 VUs) | First seeds 20 captured payments, injects 100 competing `payment_intent.succeeded` rows (5x per payment), verifies DB unique constraint (`23505`) blocks exact duplicate `provider_event_id`, drains initial confirmation; then injects 60 late duplicates (3x per payment, 160 total) while k6 fires 60 concurrent `POST /api/v1/admin/payments/:paymentId/reconcile` requests | `smoke` | Single payment application, single reservation consumption, 20 confirmed checkouts, 160 settled events + SQL invariants |
| 13 | `checkout-expiration-burst` | `shared-iterations` (60 iters across 12 VUs) | Configures `PERF_CHECKOUT_RESERVATION_TTL_MINUTES=1` (minimum valid TTL) and `PERF_CHECKOUT_SWEEP_INTERVAL_MS=1000`, creates 60 unconfirmed checkouts, measures `(expired_at - reservation_expires_at)` distribution after sweep drain, and records delivery, retry, dead-letter, reservation, and inventory diagnostics (distinguishing drain timeouts from unexpected terminal outcomes) | `standard` | All 60 expired, inventory reservations released, SQL invariants |
| 14 | `mixed-commerce` | `constant-arrival-rate` (10s warmup + 25–30s measure) | 55% public browse/search, 20% customer/merchant reads, 15% cart & quote, 10% checkouts (including 3% full payment + simulator capture) | `standard` | Backlog drain + SQL invariants |
| 15 | `spike-commerce` | `ramping-arrival-rate` (15 -> 90 -> 15 iter/s) | Exploratory burst test running `mixed-commerce` across a 6x arrival-rate spike and return to baseline with separate `baseline`, `peak`, and `recovery` phase metrics | `standard` | Backlog drain, post-spike recovery + SQL invariants |

## 4. Authoritative PostgreSQL Invariants Verified After Write Runs

[verify-invariants.mjs](../../infra/performance/scripts/verify-invariants.mjs) checks directly against PostgreSQL after write-heavy runs:

1. Zero items with `on_hand < 0`, `reserved < 0`, or `reserved > on_hand`.
2. Zero mismatches between `inventory_items.reserved` and the sum of `held` rows in `inventory_reservations`.
3. Zero missing or quantity-mismatched `inventory_reservations` for active/confirmed `order_items`.
4. Zero duplicate checkouts per `(customer_user_id, idempotency_key)`.
5. Zero duplicate `payments` per `checkout_id` and zero duplicate `payment_refunds` per `(payment_id, idempotency_key)`.
6. Zero `confirmed` checkouts lacking an applied/captured payment matching `total_amount_minor`.
7. Zero missing or duplicate `inventory_reservation_events` (`reserved`, `consumed`, `released`) matching each reservation's state.

## 5. Commands

```bash
# Verify harness unit tests & Compose config
pnpm perf:test
pnpm perf:config

# Run isolated smoke or rate-limit verification
pnpm perf:smoke
pnpm perf:rate-limit

# Run orchestrated correctness & contention workloads
ORDERFLOW_PERF_ALLOW_DESTRUCTIVE=true pnpm perf:flash-sale
ORDERFLOW_PERF_ALLOW_DESTRUCTIVE=true pnpm perf:duplicate-events
ORDERFLOW_PERF_ALLOW_DESTRUCTIVE=true pnpm perf:expiration-burst

# Run full baseline campaign (or filtered subset via --only)
ORDERFLOW_PERF_ALLOW_DESTRUCTIVE=true pnpm perf:baseline -- --campaign-id baseline-v060

# Run standalone DB invariant check
ORDERFLOW_PERF_ALLOW_DESTRUCTIVE=false pnpm perf:verify-invariants
```
