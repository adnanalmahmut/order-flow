# OrderFlow Engineering Roadmap

## Phase 1 — Backend Foundation (PR Stages 01–12)

| Stage | Area | Status | Notes |
| --- | --- | --- | --- |
| 01 | Monorepo Foundation | Completed | pnpm workspaces, ESM, NestJS 12, TypeScript 6 |
| 02 | Code Quality & CI | Completed | Oxlint (`--type-aware`), Prettier, Vitest, GitHub Actions |
| 03 | Configuration Management | Completed | Fail-fast Zod env configs |
| 04 | HTTP Foundation | Completed | Request ID, Helmet, CORS, CSRF, Zod pipes/serializers, API versioning |
| 05 | Error Handling & Logging | Completed | RFC 9457 Problem Details, Problem Registry, Pino structured logging |
| 06 | Database Infrastructure | Completed | PostgreSQL 17, `pg` Pool, Drizzle ORM, migrations, serializable helper |
| 07 | Redis & Health Checks | Completed | Redis client, global rate limiting, `/api/health/live` & `/api/health/ready` |
| 08 | Authentication | Completed | Better Auth, `__Host-` cookies, email verification, password reset, mail transport |
| 09 | Authorization & Multi-tenancy | Completed | `@repo/authz-policy`, Global/Org RBAC, `@Authorize()`, fail-closed guard, P0 org-creation gate |
| 10 | OpenAPI & API Contracts | Completed | Scalar `/docs`, separated Business/Auth OpenAPI, offline export, drift & `oasdiff` CI |
| 11 | Architecture Enforcement | Completed | `dependency-cruiser`, architecture tests, ADRs, `AGENTS.md`, `ARCHITECTURE.md` |
| 12 | Foundation Verification | Completed | Local Compose, Redis global rate limiting, prod auth/pool/docs hardening, readiness audit |

## Phase 2 — Core Commerce Domain (Post-Foundation)

- **Merchant Onboarding:** Application submission and administrative review provision a draft store, organization, and owner membership in one transaction.
- **Store Management:** Owners publish draft stores. Organization administrators can edit profiles. Platform administrators can suspend and reactivate stores. Public browsing shows active stores.
- **Catalog:** Shared categories, tenant-owned products, USD pricing, and public browsing of active products in active stores.
- **Inventory:** Organization-scoped stock adjustments, quantity checks, operation retries, and immutable movement history.
- **Multi-Store Cart:** Persistent customer carts with server-calculated USD totals and explicit availability for every line.

## Phase 3 — Checkout & Orders (Post-Core Commerce)

- **Orders Domain:** Immutable multi-store order snapshots (`checkouts`, `store_orders`, `order_items`), exact `bigint` USD minor-unit totals, database-enforced lifecycle transitions (`pending_payment -> confirmed | cancelled | expired`), and tenant-isolated customer, merchant, and admin read endpoints.
- **Inventory Reservations:** Transactional `inventory_reservations` and immutable `inventory_reservation_events` ledger with deterministic `product_id` lock ordering, all-or-nothing batch holds, and idempotent release/consumption.
- **Checkout Orchestration:** Cart revision tracking, SHA-256 quote validation (`POST /api/v1/checkout/quote`), atomic multi-store checkout creation (`POST /api/v1/checkouts`) with `Idempotency-Key` replay, customer cancellation (`POST /api/v1/checkouts/:checkoutId/cancel`), configurable `FOR UPDATE SKIP LOCKED` reservation expiration sweep (to be replaced/extended in Distributed Processing), and internal `CheckoutFacade` payment confirmation boundary.

## Phase 4 — Payments

- **Payments Domain:** Three-dimensional payment model (`payments`, `payment_refunds`, `payment_gateway_operations`, `payment_provider_events`), PostgreSQL immutability/transition triggers, USD integer bounds (`50..99,999,999` minor units), provider-neutral `PaymentGateway`, RBAC (`payment: ['list', 'read', 'reconcile']`), and redacted customer/admin read endpoints.
- **Orchestration, Compensation & Simulated Provider:** External `Tx A -> Provider -> Tx B` boundary, `POST /api/v1/checkouts/:checkoutId/payment`, atomic checkout confirmation on capture via `CheckoutFacade.confirmPaidCheckout()`, compensating full refunds on late capture after expiration/cancellation, bounded lease/fence recovery, administrative reconciliation (`POST /api/v1/admin/payments/:paymentId/reconcile`), and dev/test `SimulatedPaymentGateway`.
- **Stripe Test Mode & Signed Webhooks:** Fail-fast `stripe_test` configuration rejecting live keys, pinned `stripe` SDK adapter with 23-hour replay limits, raw-body preservation, and HMAC-verified `POST /api/webhooks/stripe` receipt and retrieval processing.

## Phase 5 — Distributed Processing

- **Independent Worker & BullMQ Foundation:** Dedicated `WorkerModule` / `worker.main` composition root with separate worker PostgreSQL pool configuration, Redis/BullMQ queue infrastructure (`commerce-events`, `checkout-processing`, `payment-processing`), controller-free `*CoreModule` exports, and multi-entry Rspack builds.
- **Transactional Outbox, Inbox & DLQ Tooling:** PostgreSQL `outbox_events`, `outbox_deliveries`, `inbox_messages`, and `outbox_dead_letter_audits` tables with immutability/monotonicity triggers, lease-fenced relay and repair sweeps, transactional inbox execution, and `messaging.cli` (`worker:status`, `dlq:list`, `dlq:replay`).
- **Distributed Workflows & Circuit Breaker:** Transactional checkout lifecycle events (`checkout.created.v1`, `checkout.cancelled.v1`, `checkout.expired.v1`), early-delivery rescheduling without inbox writes, checkout-to-payments consumer (`payments.checkout_lifecycle`), targeted payment job scheduling, gateway circuit breaker preserving attempt budgets and replay windows, and HTTP `RemoteSimulatedPaymentGateway` test boundary.
- **Runtime Cutover & Verification:** Removed recurring API background timers, added upgrade compatibility and 2-API + 2-worker multi-process verification suites across queue-Redis outages, `SIGKILL` recovery, dead-letter replay, and financial consistency.

## Phase 6 — Observability

- **Telemetry Foundation:** Pinned OpenTelemetry SDK with OTLP HTTP exporters, telemetry-first entrypoints compatible with the Rspack ESM bundle, typed `OTEL_*` configuration (disabled by default, CLI off), per-runtime resource identity, trace-correlated Pino logs with a single OTLP log path, in-process attribute policy and redaction, and bounded shutdown flushing.
- **Distributed Tracing:** HTTP (route-normalized), PostgreSQL, application Redis and BullMQ Redis instrumentation, transaction retry spans, domain orchestration spans, durable W3C context on `outbox_events`, BullMQ native telemetry propagation, and untrusted-context handling for signed Stripe webhooks.
- **Metrics & Service Indicators:** Central metrics registry with bounded labels, HTTP/runtime/PostgreSQL/Redis/BullMQ metrics, PostgreSQL-authoritative backlog observations, committed-only business counters, circuit breaker metrics, and documented SLIs/SLOs with PromQL.
- **Dashboards & Operational Verification:** Pinned local Grafana LGTM stack, seven provisioned dashboards, fourteen alert rules, trace↔log navigation, runbooks, deterministic telemetry verification suite, and a real-stack smoke test.

## Phase 7 — Performance & Load Testing

- **Isolated Benchmark Environment & Workloads:** Dedicated Compose topology (PostgreSQL 17, Redis 8, Nginx LB, simulated gateway, pinned k6 `1.0.0`), fail-closed target/database safety guards, deterministic dataset seeders, normal rate-limit `429` verification, and 13 reusable k6 commerce/spike workloads.
- **Profiling & Optimization:** `v0.6.0-observability` baseline campaign, `pg_stat_statements` + `EXPLAIN (ANALYZE, BUFFERS)` query tuning (merchant orders pagination before checkout lookup, select-first cart locking, batched outbox CAS commits), concurrency isolation benchmarks, runtime pool/concurrency tuning, and backlog lag accuracy fix.
- **Scaling, Endurance & CI Verification:** Fixed-budget and added-capacity scaling matrices (`1+1` to `2+4`), `15m` endurance soak verification, flash-sale (`1,000 -> 100`) and lifecycle invariant checks, Grafana Dashboard `07` k6 Prometheus integration, and fast PR `perf-smoke` + manual benchmark CI workflows.

## Phase 8 — Reliability & Chaos Engineering

- **Reliability Foundation & Observability Accuracy:** Fail-closed chaos runner with container/database/Redis/simulator identity checks, non-overlapping locks, `waitForBacklogDrain()` coverage of `dispatching`/overdue/recovery work, early vs eligible vs recovery outbox metrics, bounded readiness/Redis/pool timeouts, and bounded API shutdown (`chaos:smoke`).
- **Infrastructure & Distributed Recovery:** Independent application Redis vs queue Redis topology (`compose.reliability.yaml`), Nginx non-retrying upstream configuration, single/total API and worker `SIGTERM`/`SIGKILL` recovery, queue-Redis `FLUSHDB` reconstruction, fail-closed application Redis outage verification, PostgreSQL volume-preserved restart/pool exhaustion/`SERIALIZABLE` retry checks, poison-message isolation, and `review_required` preservation across DLQ replay (`chaos:infra`).
- **Payment Provider Resilience & Financial Audit:** Stateful payment simulator fault plans (`/control/faults`), before/after execution barriers (`/control/barriers`), durable `SIM_STATE_FILE` state, 1-to-1 PostgreSQL-to-simulator financial audit (`evaluateFinancialAuditWithPool`), ambiguous `drop_before`/`drop_after`/`timeout_after` replay verification, capture-vs-expiration races, dual-worker capture deduplication, and circuit-breaker retry-budget protection (`chaos:payments`).
- **Combined Faults Under Load, Backup Drill & Operational Verification:** Multi-domain combined chaos (`worker kill + queue FLUSHDB`, `API kill + provider 503`, `worker kill + ambiguous payments`), OTLP collector outage isolation, isolated PostgreSQL `pg_dump`/`pg_restore` drill, periodic-fault endurance campaign, updated observability runbooks, and recovery objectives evaluation (`chaos:verify`, `chaos:endurance`, `chaos:backup-drill`).

## Planned

Production infrastructure provisioning, Stripe Connect & merchant payouts, fulfillment, shipping, taxes, promotions, and client applications remain future work.
