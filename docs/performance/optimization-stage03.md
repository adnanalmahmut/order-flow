# OrderFlow Stage 03 Optimization & Concurrency Report

Evidence-based optimizations implemented on branch `perf/commerce-and-database` against compiled container build `orderflow-perf-runtime:perf-stage03`, compared directly against the `v0.6.0-observability` baseline (`docs/performance/baseline-v0.6.0.md`).

## 1. PostgreSQL Query Profiling (`large-catalog` Dataset)

Profiled with `ANALYZE` + `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)` via [profile-postgres.mjs](file:///home/adnan/code/projects/order-flow/infra/performance/scripts/profile-postgres.mjs) against `10,000` products, `50` stores, `30` categories, and `15,000` historical checkouts.

| Query | Plan (Before) | Exec (Before) | Buffers Hit (Before) | Optimization Outcome (After) | Exec (After) | Buffers Hit (After) |
| --- | --- | --- | --- | --- | --- | --- |
| `public_products_list` | `Index Scan(products_pkey)` + `store_id_organization_unique` | 0.230 ms | 59 | Existing indexes sufficient | 0.324 ms | 59 |
| `public_products_category_page` | `Index Scan(product_category_page)` + `store_id_organization_unique` | 0.140 ms | 23 | Existing indexes sufficient | 0.150 ms | 23 |
| `public_products_search` | `Index Scan(products_pkey)` (`51` filtered) | 1.051 ms | 86 | Selective read latency well within budget (`17.23ms` k6 p95) | 0.875 ms | 86 |
| `public_store_products_search` | `Index Scan(product_store_page)` + `Seq Scan(stores)` (`81` filtered) | 0.562 ms | 47 | Tiny 50-row `stores` table; fast in memory | 0.495 ms | 47 |
| `merchant_products_page` | `Index Only Scan(product_tenant_key)` | 0.224 ms | 44 | Already index-only | 0.198 ms | 44 |
| `merchant_orders_page` | `Hash Join` + `top-N heapsort` + **`Seq Scan(checkouts)`** | **3.865 ms** | **769** | Split into paginated `store_orders` (`0.552ms`, `308` hits, `Bitmap Index Scan(store_order_organization_page)`) + PK batch lookup on `checkouts` (`0.865ms`, `Bitmap Index Scan`), **eliminating `Seq Scan(checkouts)`** | **0.552 + 0.865 ms** | **308 + 369** |
| `customer_checkouts_page` | `Bitmap Index Scan(checkout_customer_status_page)` | 0.141 ms | 34 | Already indexed | 0.137 ms | 34 |
| `checkout_expiration_sweep` | `Index Scan(checkout_pending_expiration_idx)` | 0.048 ms | 1 | Already partial-indexed | 0.040 ms | 1 |

Because existing composite and partial indexes already covered all catalog, customer, payment, and sweep paths—and splitting `listMerchantOrders` eliminated the `Seq Scan(checkouts)` without new indexes—no additive database migration was needed.

## 2. Caching Evaluation (Evidence-Based Rejection)

Read probes on `large-catalog` (`10,000` products, `1` API replica @ `1.0` vCPU) measured BEFORE any code optimization:
- `public-browse` @ `100 req/s`: HTTP `p50=5.15ms`, `p95=20.26ms`, `p99=37.51ms`, `perf-api` CPU `29.24%`, `perf-postgres` CPU `8.27%`.
- `catalog-search` @ `50 iter/s` (`97.25 req/s`): HTTP `p50=5.57ms`, `p95=17.23ms`, `p99=47.78ms`, `perf-api` CPU `27.21%`, `perf-postgres` CPU `13.94%`.

Since public catalog and search p95 latencies are ~`17–20ms` against a `150ms` SLO and PostgreSQL sits below `14%` CPU, an application cache layer is not justified and was **not** added, avoiding stale-catalog or invalidation complexity.

## 3. Applied Application Optimizations

1. **Merchant order keyset pagination (`!query.status` fast path):** [orders.repository.ts](file:///home/adnan/code/projects/order-flow/apps/api/src/modules/orders/orders.repository.ts) paginates `store_orders` via `store_order_organization_page` (`limit + 1`) before hydrating `checkouts` metadata by primary key in parallel with `order_items`, avoiding unpaginated `checkouts` hash-joins.
2. **Cart select-first lock path:** [cart.repository.ts](file:///home/adnan/code/projects/order-flow/apps/api/src/modules/cart/cart.repository.ts) queries `SELECT id, revision FROM carts WHERE user_id = $1 FOR UPDATE` first and only executes `INSERT ... ON CONFLICT DO NOTHING` when a user has no cart row yet, removing speculative conflict-insert WAL and lock churn from every cart update and checkout.
3. **Outbox relay single timestamp read & batched CAS commit:** [messaging.repository.ts](file:///home/adnan/code/projects/order-flow/apps/api/src/modules/messaging/messaging.repository.ts) and [outbox-relay.service.ts](file:///home/adnan/code/projects/order-flow/apps/api/src/modules/messaging/outbox-relay.service.ts) read `clock_timestamp()` once per claimed batch and commit multi-item dispatched batches in a single `SERIALIZABLE` transaction using `markDeliveriesDispatchedBatchCas` (`UPDATE ... FROM (VALUES ...)`), preserving individual dispatch trace spans and single-item CAS behavior.

*(Note: Multi-row batching of `inventory_reservations` / `inventory_reservation_events` inside `reserveForCheckout` was also evaluated and reverted to preserve the per-reservation failure-injection hook verified by `checkout-failures.integration.spec.ts`.)*

## 4. Isolated Inventory Concurrency Experiment

Executed via [experiment-inventory-concurrency.mjs](file:///home/adnan/code/projects/order-flow/infra/performance/scripts/experiment-inventory-concurrency.mjs) on PostgreSQL 17 (`pg.Pool` `max=20`, temporary isolated schema with identical `CHECK (on_hand >= 0 AND reserved >= 0 AND reserved <= on_hand)` constraints and reservation event ledger inserts):

| Strategy | Workload | Total (ms) | Attempts/s | Reserved | Conflicts | Retries (`40001`) | Errors | p50 (ms) | p95 (ms) | p99 (ms) | Invariants |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `serializable` | `low-contention` (`200` products, `20` workers, `1,000` tries) | 1515 | 660.07 | 1000 | 0 | 253 | 0 | 14.18 | 74.16 | 200.61 | Pass |
| `serializable` | `hot-product` (`1` product @ `100` stock, `50` workers, `1,000` tries) | 807 | 1239.16 | 100 | 875 | 550 | 25 | 21.08 | 174.50 | 296.30 | Pass |
| `explicit_row_lock` | `low-contention` | 983 | 1017.29 | 1000 | 0 | 0 | 0 | 9.88 | 62.73 | 67.06 | Pass |
| `explicit_row_lock` | `hot-product` | 741 | 1349.53 | 100 | 900 | 0 | 0 | 23.65 | 110.08 | 192.33 | Pass |
| `atomic_conditional_update` | `low-contention` | 835 | 1197.60 | 1000 | 0 | 0 | 0 | 9.33 | 60.00 | 64.92 | Pass |
| `atomic_conditional_update` | `hot-product` | 487 | 2053.39 | 100 | 900 | 0 | 0 | 9.80 | 103.86 | 151.28 | Pass |

- **Trade-offs:** Under `SERIALIZABLE` isolation without external row-lock serialization, predicate lock conflicts produced `253` retries on `low-contention` and `550` retries + `25` retry-exhausted failures under 50-way `hot-product` contention. `explicit_row_lock` (`READ COMMITTED` + `FOR UPDATE`) eliminated retries and errors completely. Single-statement `atomic_conditional_update` delivered the highest throughput (`2053.39/s` hot-product, `1.66x` `serializable` and `1.52x` `explicit_row_lock`) by collapsing lock acquisition and stock update into one statement.
- **Production choice:** OrderFlow's production checkout transaction spans cart locking, customer eligibility checks, order snapshots, reservations, and outbox publication across modules. Because it already acquires explicit row locks in deterministic ID order and recorded `0` serialization retries and `0` errors in end-to-end `flash-sale`, retaining the existing production `SERIALIZABLE` + ordered `FOR UPDATE` mechanism preserves cross-table guarantees without weakening isolation or adding runtime-selectable flags.

## 5. Single-Variable Runtime Tuning & Telemetry Overhead

Executed via [experiment-runtime-tuning.mjs](file:///home/adnan/code/projects/order-flow/infra/performance/scripts/experiment-runtime-tuning.mjs) on `orderflow-perf-runtime:perf-stage03` (`1 API + 1 Worker`):

| Case | Parameter Change | Workload | HTTP req/s | WF/s | HTTP p50 (ms) | HTTP p95 (ms) | HTTP p99 (ms) | Checkout p95 (ms) | Decision |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `default_pools_full_purchase_5` | `API_POOL=10, WRK_POOL=5, CONC=5` | `full-purchase @ 5/s` | 145.36 | 3.96 | 20.42 | 178.72 | 571.78 | 158.6 | Baseline reference |
| `api_pool_16_full_purchase_5` | `API_POOL=16` | `full-purchase @ 5/s` | 151.36 | 4.00 | 14.82 | 129.00 | 269.55 | 108.0 | **Adopted** (-28% p95, -53% p99) |
| `api_pool_20_full_purchase_5` | `API_POOL=20` | `full-purchase @ 5/s` | 154.08 | 4.12 | 15.20 | 111.57 | 279.38 | 107.5 | **Rejected** (higher p99; leaves less room for 2–4x replica connection budget) |
| `worker_pool_8_conc_10_full_purchase_5` | `API_POOL=16, WRK_POOL=8, CONC=10` | `full-purchase @ 5/s` | 149.20 | 4.00 | 13.53 | 112.14 | 224.56 | 134.0 | **Adopted** (-17% HTTP p99, 54.9% API CPU) |
| `outbox_batch_50_checkout_20` | `OUTBOX_BATCH=50` | `single-store-checkout @ 20/s` | 80.16 | 20.04 | 10.86 | 114.59 | 276.88 | 200.0 | Reference (`poolWait=4`) |
| `outbox_batch_100_checkout_20` | `OUTBOX_BATCH=100` | `single-store-checkout @ 20/s` | 80.00 | 20.00 | 10.66 | 35.17 | 84.76 | 48.1 | **Adopted** (-69% p95, `poolWait=0`) |
| `telemetry_enabled_mixed_50` | `PERF_OBSERVABILITY=true`, `OTEL_SDK_DISABLED=false` | `mixed-commerce @ 50/s` | 86.16 | 50.04 | 8.62 | 45.27 | 76.37 | 64.5 | **Kept enabled** (`apiCpu=66.46%`) |
| `telemetry_disabled_mixed_50` | `PERF_OBSERVABILITY=false`, `OTEL_SDK_DISABLED=true` | `mixed-commerce @ 50/s` | 85.80 | 50.04 | 7.41 | 48.97 | 144.41 | 105.4 | Comparison baseline (`apiCpu=62.01%`) |

Updated defaults in [`.env.performance.example`](file:///home/adnan/code/projects/order-flow/infra/compose/.env.performance.example): `PERF_API_DB_POOL_MAX=16`, `PERF_WORKER_DB_POOL_MAX=8`, `PERF_QUEUE_CONCURRENCY=10`, `PERF_OUTBOX_RELAY_BATCH_SIZE=100`. Even with 2 API replicas and 4 workers (`2*16 + 4*8 = 64` connections), total connections stay safely under PostgreSQL `max_connections=100`. Telemetry adds ~`4.5` percentage points of API CPU (`62.01% -> 66.46%`) and ~`1.2ms` median latency, so full OTel + Prometheus observability remains enabled in standard benchmark profiles.

## 6. End-to-End Before vs After Comparison (`1 API + 1 Worker`, `PERF_OBSERVABILITY=true`)

Comparing `baseline-v060` (`orderflow-perf-runtime:v0.6.0-observability`) against `after-stage03` (`orderflow-perf-runtime:perf-stage03` with adopted tuning):

| Workload | Before Throughput | After Throughput | Before HTTP p95 / p99 (ms) | After HTTP p95 / p99 (ms) | Before Checkout p95 | After Checkout p95 | Before API CPU % | After API CPU % | Invariants |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `public-browse-100-r1` | 100.03 req/s | 100.00 req/s | 13.12 / 42.21 | 6.96 / 31.94 | n/a | n/a | 36.38 | 29.55 | n/a |
| `public-browse-200-r1` | 200.08 req/s | 200.00 req/s | 56.94 / 92.86 | 14.13 / 57.16 | n/a | n/a | 57.06 | 41.31 | n/a |
| `catalog-search-50-r1` | 97.36 req/s (50.00 wf/s) | 97.44 req/s (50.04 wf/s) | 16.35 / 87.72 | 6.32 / 9.81 | n/a | n/a | 33.60 | 27.74 | n/a |
| `authenticated-reads-50-r1` | 150.00 req/s (50.00 wf/s) | 150.12 req/s (50.04 wf/s) | 67.77 / 97.07 | 20.20 / 76.72 | n/a | n/a | 76.88 | 71.19 | n/a |
| `cart-and-quote-25-r1` | 100.16 req/s (25.04 wf/s) | 100.00 req/s (25.00 wf/s) | 118.34 / 199.08 | **14.81 / 59.83** | n/a | n/a | 67.89 | 56.08 | n/a |
| `single-store-checkout-10-r1` | 10.03 chk/s | 10.03 chk/s | 36.63 / 58.35 | 17.53 / 21.52 | 51.0 ms | 21.0 ms | 50.73 | 35.96 | Pass |
| `single-store-checkout-20-r1` | 20.04 chk/s | 20.04 chk/s | 30.91 / 80.87 | 24.51 / 53.99 | 49.0 ms | 29.0 ms | 61.44 | 60.80 | Pass |
| `multi-store-checkout-10-r1` | 10.04 chk/s | 10.00 chk/s | 24.80 / 35.36 | 26.42 / 43.47 | 33.1 ms | 32.5 ms | 39.92 | 50.67 | Pass |
| `full-purchase-2-r1` | 1.80 chk/s (`6` dropped) | 1.84 chk/s (`5` dropped) | 81.77 / 233.17 | 23.12 / 50.40 | 75.8 ms | 23.5 ms | 43.03 | 30.05 | Pass |
| `full-purchase-5-r1` | 3.60 chk/s (`39` dropped) | 4.04 chk/s (`27` dropped) | 1780.89 / 2288.85 | **61.43 / 110.12** | 1737.8 ms | **74.0 ms** | 79.70 | 58.19 | Pass |
| `mixed-commerce-30-r1` | 30.00 wf/s | 30.00 wf/s | 33.39 / 62.14 | 18.23 / 43.46 | 76.0 ms | 27.0 ms | 53.34 | 43.09 | Pass |
| `mixed-commerce-50-r1` | 50.04 wf/s | 50.04 wf/s | 46.39 / 83.32 | **27.14 / 64.07** | 65.5 ms | **37.0 ms** | 63.56 | 62.08 | Pass |
| `idempotency-replay-r1` | 17.11 req/s (15 chk, 10 409) | 18.91 req/s (15 chk, 10 409) | 364.86 / 422.02 | 486.10 / 500.04 | 415.2 ms | 498.8 ms | 0.39 | 20.53 | Pass |
| `flash-sale` (`1,000 -> 100`) | 112.03 req/s (`11.20` chk/s) | **155.30 req/s (`15.53` chk/s)** | 1094.20 / 1703.01 | **648.16 / 812.71** | 1762.9 ms | **928.3 ms** | 53.71 | 58.11 | Pass (100/100) |
| `duplicate-provider-events` | 100.51 req/s (`160/160` settled) | **165.82 req/s (`160/160` settled)** | 144.25 / 156.31 | **102.43 / 117.19** | n/a | n/a | 0.39 | 0.39 | Pass |
| `checkout-expiration-burst` | 6.65/s (`lateness p95=2.884s`) | 6.16/s (`lateness p95=3.635s`) | 357.15 / 373.83 | 427.03 / 466.85 | 359.2 ms | 428.2 ms | 64.00 | 66.79 | Pass |

*Note on `full-purchase` end-to-end confirmation duration:* `workflow p95` remained `~17.5s` (down from `23.4s` at `5/s`) because simulator capture confirmation waits for worker payment reconciliation scheduling rather than an HTTP request bottleneck; HTTP checkout creation `p95` improved from `1737.8ms` to `74.0ms`, eliminating DB pool contention (`poolWait`: `59 -> 1`).
