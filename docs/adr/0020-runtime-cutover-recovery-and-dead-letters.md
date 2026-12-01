# ADR 0020: Runtime Cutover, Recovery, and Operator Dead-Letter Tooling

- **Status:** Accepted
- **Date:** 2026-12-01

## Context

With worker consumers, transactional outbox relay/repair, inbox deduplication, and gateway circuit breaking active (ADRs 0017–0019), running legacy `setInterval` sweeps inside the HTTP API process would duplicate background polling alongside workers and encourage coupling HTTP request availability to queue transport health. Operators also need non-invasive status inspection and safe replay controls without writing to HTTP routes or touching financial rows manually.

## Decision

1. **Remove recurring background timers from the HTTP API:**
   - Remove `OnApplicationBootstrap` `setInterval` timers from `CheckoutExpirationService` and `PaymentReconciliationService`.
   - Keep `runSweep()` and targeted `*ById()` methods callable programmatically and in worker repair loops.
   - Preserve Redis-independent PostgreSQL commits on HTTP API write endpoints (`POST /api/v1/checkouts`, `POST /api/v1/checkouts/:checkoutId/cancel`, `POST /api/v1/admin/payments/:paymentId/reconcile`, and `POST /api/webhooks/stripe`).

2. **Multi-process worker execution and status/DLQ CLI:**
   - Default `pnpm dev` starts both API (`dev:api`) and worker (`dev:worker`) in parallel; `pnpm start:worker` runs compiled `dist/worker.main`.
   - `apps/api/src/messaging.cli.ts` forces `WORKER_CONSUMERS_ENABLED=false` and `LOG_LEVEL=silent`, and adds `worker:status` alongside `dlq:list` and `dlq:replay` to report outbox state counts, oldest undelivered age, due expired checkouts, and due payment work counts in JSON.

3. **CI and multi-process / upgrade verification:**
   - CI builds all bundles (`dist/main.js`, `dist/worker.main.js`, `dist/messaging.cli.js`) before running integration tests and verifies schema/migration integrity with `pnpm db:check`.
   - Upgrade integration tests seed historical pre-messaging rows (`checkouts`, `inventory_reservations`, `payment_gateway_operations`, `payment_provider_events`, `payment_refunds`, admin verifications) and prove worker repair completes them without resetting finite retry budgets.
   - Multi-process integration tests verify 2 compiled API processes and 2 compiled worker processes across PostgreSQL, Redis, queue-Redis outages, `SIGKILL` crashes, duplicate deliveries, dead-letter CLI replays, circuit breaking, and replay-window enforcement.

## Consequences

- API processes serve HTTP traffic strictly without background sweep loops or Redis-coupled business commits.
- Multi-instance API and worker deployments coordinate safely through PostgreSQL row locks, optimistic fence tokens, unique inbox keys, and generation-fenced outbox deliveries.
