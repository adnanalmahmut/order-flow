# ADR 0023: Commerce Query Pagination, Cart Locking, Outbox Batching, and Pool Sizing

- **Status:** Accepted
- **Date:** 2026-12-02

## Context

Baseline profiling against PostgreSQL 17 and Redis 8 under `v0.6.0-observability` identified concrete database round-trip, plan, and connection-pool bottlenecks across merchant order listing, cart locking, outbox dispatch updates, and initial runtime pool/concurrency settings, while high-contention flash-sale workloads tested checkout isolation and inventory locking.

## Decision

1. **Paginate `store_orders` before joining `checkouts` in unfiltered merchant order listings (`apps/api/src/modules/orders/orders.repository.ts`):**
   - When listing merchant orders without a status filter, fetch the keyset page (`limit + 1`) from `store_orders` using `store_order_organization_page` first, then look up the corresponding `checkouts` rows by primary key in parallel with `order_items`. This eliminates a sequential scan over `checkouts`.
2. **Select-first cart lock (`apps/api/src/modules/cart/cart.repository.ts`):**
   - Query `carts` `FOR UPDATE` by `customer_user_id` before issuing `INSERT ... ON CONFLICT DO NOTHING`, executing the upsert path only when no cart row exists yet.
3. **Batched CAS completion and single timestamp read in outbox relay (`apps/api/src/modules/messaging/outbox-relay.service.ts`, `messaging.repository.ts`):**
   - Read PostgreSQL `clock_timestamp()` once per relay batch and commit two or more dispatched deliveries in a single `UPDATE ... FROM (VALUES ...)` CAS statement (`markDeliveriesDispatchedBatchCas`), retaining the single-row path when a batch contains one delivery.
4. **Retain `SERIALIZABLE` checkout transactions with ordered `FOR UPDATE` locks (`apps/api/src/modules/checkout/`, `inventory/`):**
   - Benchmark comparisons between `SERIALIZABLE`, explicit row locks, and atomic conditional updates confirmed higher standalone hot-row throughput for lock-free/row-lock updates, but end-to-end production checkout spans cart locking, order creation, reservations, and outbox publishing with zero measured serialization retries under 1,000-customer flash-sale contention. Preserving the existing transaction isolation avoids weakening cross-table invariants.
5. **Tuned Compose benchmark defaults and telemetry retention (`infra/compose/.env.performance.example`):**
   - Increase benchmark pool and worker concurrency defaults (`PERF_API_DB_POOL_MAX=16`, `PERF_WORKER_DB_POOL_MAX=8`, `PERF_QUEUE_CONCURRENCY=10`, `PERF_OUTBOX_RELAY_BATCH_SIZE=100` for single-replica baseline; `12`/`8` per replica under `2 API + 2 Worker`), and retain OpenTelemetry export rather than disabling telemetry (+4.5% measured API CPU overhead).
6. **Accurate unclaimed oldest-due provider event lag (`apps/api/src/modules/payments/payments.repository.ts`):**
   - Align `ev_oldest_due_s` in `observeBacklog` with `ev_due` by excluding rows with an active claim (`event_claim_until > clock_timestamp()`).

## Consequences

- Query latency, checkout tail latency, connection-pool queueing, and outbox relay update overhead improved significantly without altering API contracts, database constraints, or transaction isolation.
- Remaining multi-step latency is dominated by simulated gateway round-trips (`15 ms` per payment call) and Node.js CPU saturation on single-host test hardware.
