# OrderFlow Baseline Benchmark Report — `v0.6.0-observability`

> **Historical measurement:** These results were captured against `v0.6.0-observability` before later query, checkout, and payment refactoring, and are kept as historical baseline evidence rather than measurements of the current `main` revision.

Measured against compiled container build `orderflow-perf-runtime:v0.6.0-observability` (Git tag `v0.6.0-observability`) using the k6 harness under isolated Docker Compose execution (`campaignId=baseline-v060`).

## 1. Environment & Topology Under Test

| Parameter | Value |
| --- | --- |
| Host Hardware / OS | Intel Core Ultra 7 155H, 4 vCPUs, 9.7 GiB RAM, WSL2 Linux `6.18.58.1` (`x64`) |
| Runtimes & Versions | Node `v26.13.1`, PostgreSQL `17.11`, Redis `8.10.1`, k6 `v1.0.0` (`grafana/k6:1.0.0`), Nginx `1.27-alpine` |
| Topology & Limits | 1 `perf-api` (`1.0` CPU, `512m`, `DB_POOL_MAX=10`), 1 `perf-worker` (`0.5` CPU, `512m`, `DB_POOL_MAX=5`, `QUEUE_CONCURRENCY=5`), 1 `perf-postgres` (`1.0` CPU, `1g`, `max_connections=100`), 1 `perf-redis` (`0.25` CPU, `256m`), 1 `perf-lb` (`0.25` CPU, `128m`), 1 `perf-payment-sim` (`0.25` CPU, `256m`), `perf-k6` (`1.0` CPU, `512m`) |
| Worker & Pool Intervals | `DB_POOL_CONNECTION_TIMEOUT_MS=2000`, `OUTBOX_RELAY_INTERVAL_MS=500` (batch 50), `PAYMENTS_RECONCILIATION_INTERVAL_MS=2000` (batch 25), `CHECKOUT_SWEEP_INTERVAL_MS=5000`, `CHECKOUT_RESERVATION_TTL_MINUTES=15` |
| Simulator Latency | `15ms` deterministic (`0ms` jitter) |
| Rate-Limit Profile | `benchmark` (`THROTTLE_LIMIT=100000/60s`, `BETTER_AUTH_RATE_LIMIT_ENABLED=false`) for capacity runs; normal `THROTTLE_LIMIT=100/60s` verified separately via `pnpm perf:rate-limit` (30 HTTP 429s) |
| Telemetry | `PERF_OBSERVABILITY=true` (`grafana/otel-lgtm:0.41.0`), `OTEL_TRACES_SAMPLER_ARG=0.1`, metric export interval `5000ms` |

## 2. Throughput & Latency Baseline (`standard` Dataset)

All throughput runs used a `10s` warmup window followed by a `25s` or `30s` steady-state measurement window. All `idempotency-replay` and write runs drained active outbox/payment backlogs and passed authoritative PostgreSQL invariant checks (`invariantsPassed=true`).

### 2.1 Public Reads, Authenticated Reads & Cart/Quote

| Run Key | Target Rate | Achieved HTTP req/s | Achieved Workflows/s | HTTP p50 (ms) | HTTP p95 (ms) | HTTP p99 (ms) | Dropped Iters | Failures | `perf-api` CPU % | `perf-postgres` CPU % | `perf-k6` CPU % | API Event Loop p99 (ms) | API DB Pool Max Util |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `public-browse-25-r1` | 25/s | 24.80 | 24.80 | 9.98 | 54.73 | 142.17 | 11 | 0 | 24.53 | 6.73 | 9.57 | 100.3 | 0.10 |
| `public-browse-50-r1` | 50/s | 49.63 | 49.63 | 10.39 | 162.14 | 483.89 | 21 | 0 | 28.63 | 12.65 | 14.10 | 63.0 | 0.20 |
| `public-browse-50-r2` | 50/s | 50.00 | 50.00 | 6.65 | 12.81 | 33.63 | 0 | 0 | 27.33 | 7.72 | 9.74 | 18.2 | 0.10 |
| `public-browse-50-r3` | 50/s | 50.03 | 50.03 | 6.41 | 10.64 | 28.71 | 0 | 0 | 24.41 | 8.23 | 8.85 | 13.2 | 0.10 |
| `public-browse-100-r1` | 100/s | 100.03 | 100.03 | 5.39 | 13.12 | 42.21 | 0 | 0 | 36.38 | 11.94 | 14.67 | 29.3 | 0.30 |
| `public-browse-100-r2` | 100/s | 100.03 | 100.03 | 6.03 | 30.43 | 74.91 | 0 | 0 | 43.53 | 13.45 | 15.58 | 37.7 | 1.00 |
| `public-browse-100-r3` | 100/s | 100.03 | 100.03 | 5.45 | 13.55 | 52.72 | 0 | 0 | 34.10 | 12.00 | 15.68 | 38.7 | 0.60 |
| `public-browse-200-r1` | 200/s | 200.08 | 200.08 | 5.09 | 56.94 | 92.86 | 0 | 0 | 57.06 | 20.65 | 26.01 | 51.5 | 0.20 |
| `catalog-search-25-r1` | 25/s | 47.72 | 25.04 | 7.33 | 10.39 | 24.23 | 0 | 0 | 24.11 | 9.69 | 7.74 | 36.4 | 0.10 |
| `catalog-search-50-r1` | 50/s | 97.36 | 50.00 | 6.42 | 16.35 | 87.72 | 0 | 0 | 33.60 | 19.49 | 13.65 | 45.6 | 1.00 |
| `authenticated-reads-25-r1` | 25/s | 75.00 | 25.00 | 8.78 | 17.32 | 43.69 | 0 | 0 | 54.38 | 13.47 | 7.63 | 88.3 | 0.10 |
| `authenticated-reads-50-r1` | 50/s | 150.00 | 50.00 | 9.78 | 67.77 | 97.07 | 0 | 0 | 76.88 | 21.16 | 11.50 | 89.0 | 0.70 |
| `cart-and-quote-10-r1` | 10/s | 40.16 | 10.04 | 12.51 | 24.32 | 46.64 | 0 | 0 | 42.39 | 12.05 | 4.68 | 84.9 | 0.70 |
| `cart-and-quote-25-r1` | 25/s | 100.16 | 25.04 | 13.82 | 118.34 | 199.08 | 0 | 0 | 67.89 | 21.55 | 9.56 | 89.1 | 0.40 |

### 2.2 Checkouts, Full Purchase & Mixed Commerce

| Run Key | Target Rate | HTTP req/s | Workflows/s | Checkouts/s | HTTP p95 (ms) | HTTP p99 (ms) | Checkout p95 (ms) | Workflow p95 (ms) | Dropped Iters | Conflicts / Fails | `perf-api` CPU % | `perf-worker` CPU % | `perf-postgres` CPU % | API/Wrk Pool Max | Invariants |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `single-store-checkout-2-r1` | 2/s | 8.00 | 2.00 | 2.00 | 35.23 | 50.58 | 40.5 | 103.2 | 0 | 0 / 0 | 20.24 | 2.19 | 5.86 | 0.1 / 0.2 | Pass |
| `single-store-checkout-5-r1` | 5/s | 20.13 | 5.03 | 5.03 | 32.38 | 45.43 | 42.0 | 95.0 | 0 | 0 / 0 | 33.29 | 3.16 | 12.11 | 0.1 / 0.2 | Pass |
| `single-store-checkout-5-r2` | 5/s | 20.13 | 5.03 | 5.03 | 32.81 | 42.64 | 38.5 | 92.2 | 0 | 0 / 0 | 33.46 | 2.84 | 11.20 | 0.1 / 0.2 | Pass |
| `single-store-checkout-5-r3` | 5/s | 20.13 | 5.03 | 5.03 | 35.18 | 54.53 | 52.6 | 99.0 | 0 | 0 / 0 | 25.33 | 2.99 | 10.78 | 0.1 / 0.2 | Pass |
| `single-store-checkout-10-r1` | 10/s | 40.13 | 10.03 | 10.03 | 36.63 | 58.35 | 51.0 | 113.1 | 0 | 0 / 0 | 50.73 | 3.32 | 17.48 | 0.2 / 0.2 | Pass |
| `single-store-checkout-10-r2` | 10/s | 40.13 | 10.03 | 10.03 | 19.47 | 24.04 | 24.0 | 54.1 | 0 | 0 / 0 | 35.41 | 2.46 | 12.92 | 0.1 / 0.2 | Pass |
| `single-store-checkout-10-r3` | 10/s | 40.13 | 10.03 | 10.03 | 21.18 | 28.90 | 26.0 | 61.0 | 0 | 0 / 0 | 34.79 | 2.99 | 14.55 | 0.2 / 0.2 | Pass |
| `single-store-checkout-20-r1` | 20/s | 80.16 | 20.04 | 20.04 | 30.91 | 80.87 | 49.0 | 127.0 | 0 | 0 / 0 | 61.44 | 4.81 | 24.33 | 0.4 / 0.2 | Pass |
| `multi-store-checkout-5-r1` | 5/s | 20.16 | 5.04 | 5.04 | 21.48 | 29.03 | 27.8 | 69.8 | 0 | 0 / 0 | 23.38 | 2.08 | 9.63 | 0.1 / 0.2 | Pass |
| `multi-store-checkout-10-r1` | 10/s | 40.16 | 10.04 | 10.04 | 24.80 | 35.36 | 33.1 | 73.5 | 0 | 0 / 0 | 39.92 | 2.72 | 14.51 | 0.1 / 0.2 | Pass |
| `full-purchase-2-r1` | 2/s | 66.88 | 1.80 | 1.80 | 81.77 | 233.17 | 75.8 | 17446.2 | 6 | 0 / 0 | 43.03 | 5.99 | 15.35 | 0.2 / 0.2 | Pass |
| `full-purchase-5-r1` | 5/s | 69.88 | 3.60 | 3.60 | 1780.89 | 2288.85 | 1737.8 | 23408.0 | 39 | 0 / 0 | 79.70 | 11.80 | 29.48 | 1.0 / 1.0 | Pass |
| `mixed-commerce-15-r1` | 15/s | 25.36 | 15.04 | 1.08 | 31.25 | 65.60 | 71.5 | 67.5 | 0 | 0 / 0 | 47.18 | 1.30 | 6.75 | 0.1 / 0.2 | Pass |
| `mixed-commerce-30-r1` | 30/s | 51.93 | 30.00 | 2.97 | 33.39 | 62.14 | 76.0 | 80.0 | 0 | 0 / 0 | 53.34 | 2.65 | 12.52 | 0.2 / 0.2 | Pass |
| `mixed-commerce-30-r2` | 30/s | 51.97 | 30.03 | 2.97 | 30.30 | 61.68 | 54.8 | 79.0 | 0 | 0 / 0 | 55.12 | 1.69 | 12.12 | 0.1 / 0.2 | Pass |
| `mixed-commerce-30-r3` | 30/s | 52.00 | 30.03 | 2.97 | 30.25 | 59.25 | 42.0 | 71.1 | 0 | 0 / 0 | 50.83 | 2.89 | 12.53 | 0.1 / 0.2 | Pass |
| `mixed-commerce-50-r1` | 50/s | 85.96 | 50.04 | 5.04 | 46.39 | 83.32 | 65.5 | 91.5 | 0 | 0 / 0 | 63.56 | 3.46 | 16.87 | 0.2 / 0.2 | Pass |

All clean write runs recorded `dbRetriesIncrease = 0` and outbox dispatch `p95 = 0.00475s` except `full-purchase-5-r1`, which hit `dbPoolPendingMax = 59` (API/worker pool utilization `1.0`), `workerEventLoopP99Ms = 197.8ms`, and `39` dropped iterations.

## 3. Repeatability Across Comparable Profiles (3 Runs Each)

| Profile | Achieved Throughput Range | HTTP p95 Range (ms) | HTTP p99 Range (ms) | `perf-api` CPU Range |
| --- | --- | --- | --- | --- |
| `public-browse` @ 50 req/s (`r1`–`r3`) | 49.63 – 50.03 req/s | 10.64 – 162.14 ms (`r1` cold JIT; `10.64–12.81ms` warm) | 28.71 – 483.89 ms (`28.71–33.63ms` warm) | 24.41% – 28.63% |
| `public-browse` @ 100 req/s (`r1`–`r3`) | 100.03 req/s | 13.12 – 30.43 ms | 42.21 – 74.91 ms | 34.10% – 43.53% |
| `single-store-checkout` @ 5 iter/s (`r1`–`r3`) | 5.03 checkouts/s | 32.38 – 35.18 ms | 42.64 – 54.53 ms | 25.33% – 33.46% |
| `single-store-checkout` @ 10 iter/s (`r1`–`r3`) | 10.03 checkouts/s | 19.47 – 36.63 ms | 24.04 – 58.35 ms | 34.79% – 50.73% |
| `mixed-commerce` @ 30 iter/s (`r1`–`r3`) | 30.00 – 30.03 wf/s | 30.25 – 33.39 ms | 59.25 – 62.14 ms | 50.83% – 55.12% |

## 4. Concurrency, Flash-Sale, Replay & Expiration Verification

| Workload | Execution Shape | Measured Outcome | PostgreSQL Invariants |
| --- | --- | --- | --- |
| `flash-sale` | 1,000 prepared contenders racing for 100 units across 50 VUs (`112.03 req/s`, `105.9s` setup) | Exactly **100** HTTP 201 reservations (`11.20/s`), **900** expected HTTP 409 (`CHECKOUT_INSUFFICIENT_STOCK`), **0** unexpected failures; HTTP `p50=334.27ms`, `p95=1094.20ms`, `p99=1703.01ms`, `max=1951.33ms`; `802` tx rollbacks (`0` deadlocks); `apiPoolUtilMax=1.0`, `dbPoolPendingMax=39`. Separate capture phase confirmed all 100 winners in `22.86s`. | Post-contention: `on_hand=100, reserved=100, held=100`; post-capture: `on_hand=0, reserved=0, consumed=100`, 0 negative stock, 0 orphans (`passed=true`). |
| `idempotency-replay` | 20 VUs x 2 iterations (`2.34s` total) | **15** HTTP 201 checkout/replay responses with identical `checkoutId` per key, **10** HTTP 409 `CHECKOUT_IDEMPOTENCY_CONFLICT` mismatches, **0** unexpected failures; HTTP `p50=191.48ms`, `p95=364.86ms`, `p99=422.02ms`. | 0 duplicate checkouts/payments (`passed=true`). |
| `duplicate-provider-events` | Phase 1: 20 captured payments + 100 competing events (5x) + unique constraint check; Phase 2: 60 late duplicates (3x, 160 total) + 60 concurrent admin reconcile calls across 10 VUs | DB unique constraint (`23505`) blocked duplicate `provider_event_id`; Phase 2 reconciled at `100.51 req/s` (`p95=144.25ms`, `p99=156.31ms`), **0** unexpected failures, **20/20** confirmed checkouts, **160/160** events settled, **0** unsettled or `review_required`. | 0 duplicate payment applications, 0 duplicate consumptions (`passed=true`). |
| `checkout-expiration-burst` | 60 unconfirmed checkouts under `PERF_CHECKOUT_RESERVATION_TTL_MINUTES=1`, `PERF_CHECKOUT_SWEEP_INTERVAL_MS=1000` | Created at `6.65/s` (`p95=357.15ms`); all **60** expired and drained (`remaining=0`). Lateness `(expired_at - reservation_expires_at)`: `min=0.033s`, `p50=1.448s`, `p95=2.884s`, `p99=2.888s`, `max=2.890s`. | 0 held reservations left, 0 mismatches (`passed=true`). |

## 5. Observed Bottlenecks & Diagnostic Evidence

1. **Full-purchase end-to-end confirmation tail & pool saturation (`full-purchase-5-r1`):**
   - Achieving even `3.60/s` full confirmations (of `5/s` target) pushed `perf-api` to `79.70%` CPU, saturated both API and worker DB pools (`poolApi=1.0`, `poolWrk=1.0`, `dbPoolPendingMax=59`), raised HTTP `p95` from `81.77ms` (`2/s`) to `1780.89ms`, and dropped `39` iterations.
   - `pg_stat_statements` showed heavy read polling on `checkouts` (`1,157` calls, `4015.85ms` total, `max=633.62ms`) and `auth.session` (`2,793` calls, `1409.46ms` total) compounding worker reconciliation pressure (`PAYMENTS_RECONCILIATION_INTERVAL_MS=2000`, `DB_POOL_MAX=10`).
2. **Database connection pool queueing under concurrent bursts:**
   - Under `flash-sale`, `single-store-checkout` row locks on the hot `inventory_items` row (`1,100` calls, `28,739.48ms` total `exec_time`, `mean=26.13ms`, `max=1192.13ms`) held connections across `FOR UPDATE`, saturating `DB_POOL_MAX=10` (`dbPoolPendingMax=39`).
   - During an earlier unseeded cross-run experiment where ~1,800 unconfirmed checkouts from preceding write batches reached their 15-minute expiration TTL concurrently with `mixed-commerce-30-r3`, worker expiration contention caused `1,469` transaction rollbacks, `dbRetriesIncrease=556.7`, `workerPoolUtilMax=1.0`, `apiPoolUtilMax=1.0` (`dbPoolPendingMax=112`), `apiEventLoopP99Ms=3286.2ms`, and HTTP `500` connection-pool timeouts (`timeout exceeded when trying to connect` after `2000ms`), while preserving 100% of PostgreSQL invariants.
3. **API CPU consumption on authenticated reads and cart/quote workflows:**
   - `authenticated-reads-50-r1` (150 req/s) consumed `76.88%` CPU on the single `1.0`-vCPU API container while executing `5,250` `auth.session` + lateral user-join queries (`468.61ms` total DB time), making Node.js CPU/serialization + per-request session lookup the primary read bottleneck long before Postgres saturation (`perf-postgres` at `21.16%` CPU).
   - `catalog-search-50-r1` (`97.36` req/s) showed the top 3 product catalog queries totaling `1,741.20ms` DB time (`max=66.86ms`) and a transient `poolApi=1.0` spike.
4. **Cold-start JIT / warmup variance:**
   - The first cold runs (`public-browse-25-r1`: 11 dropped, `apiEventLoopP99=100.3ms`; `public-browse-50-r1`: 21 dropped, `http p95=162.14ms`) incurred V8/PostgreSQL buffer warmup overhead; once warm, `public-browse-50-r2/r3` and `100-r1/r2/r3` achieved `0` dropped iterations and `p95` between `10.64ms` and `30.43ms`.

## 6. Honest Measurement Limitations & SLO Misses

- **Shared 4-vCPU host:** All infrastructure containers, k6 load generator (`perf-k6` up to `26.01%` CPU at 200 req/s), and the LGTM observability stack shared 4 host vCPUs. Generator CPU saturation was not hit (`perf-k6` stayed <= `26%` of its `1.0` vCPU limit), cleanly isolating API/DB limits as application bottlenecks.
- **Measured SLO misses on `v0.6.0-observability` (`1 API + 1 Worker`):**
  - `full-purchase` missed its `<= 300ms` checkout SLO at `5 iter/s` (`checkout p95 = 1737.8ms`, `39` dropped iterations).
  - `public-browse` cold run `50-r1` (`p95 = 162.14ms`) and `flash-sale` extreme contention (`p95 = 1094.20ms`) exceeded `150ms` / `300ms` latency thresholds, as expected under cold warmup and 1,000-to-1 row serialization.
  - Overlapping 15-minute checkout expiration bursts saturated the single-worker / 10-connection-pool configuration.
- **Reconciliation semantics under `duplicate-provider-events`:** Calling `POST /api/v1/admin/payments/:id/reconcile` concurrently *before* initial capture events settle triggers `collection_status_mismatch` (`review_required`) by design because admin reconcile audits unapplied differences between local and provider states. The benchmark runner separates Phase 1 initial capture settlement from Phase 2 late duplicate + concurrent reconcile stress to test both properties cleanly.
