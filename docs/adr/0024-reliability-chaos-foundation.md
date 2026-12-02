# ADR 0024: Isolated Chaos Harness, Bounded Runtime Health, and Recovery Observability

- **Status:** Accepted
- **Date:** 2026-12-02

## Context

`v0.7.0-performance` established an isolated Compose + k6 harness, shared simulated payment provider, and PostgreSQL/simulator invariant verification. Before running destructive infrastructure and payment-resilience experiments, four gaps needed resolution:

1. `waitForBacklogDrain()` omitted `dispatching`, retry `backoff`, overdue checkout expirations, due payment reconciliations, and `failed` refunds, and `run-k6.mjs` did not fail when requested backlog drainage timed out.
2. `OutboxRelayService` diluted `orderflow.outbox.dispatch.latency` with zero-valued samples for future-scheduled deliveries, reused a static batch timestamp for delayed job scheduling, and emitted `dispatched` before fenced database CAS commit.
3. Readiness probes and application Redis commands had no bounded timeout or offline-queue rejection, and the API process lacked a bounded forced-shutdown timer.
4. Destructive chaos experiments needed fail-closed opt-in, live container/database/simulator/Redis namespace verification, mutual exclusion, and structured recovery measurement.

## Decision

1. **Extend the isolated performance harness for chaos experiments (`infra/performance/lib/safety.mjs`, `infra/performance/lib/chaos.mjs`):**
   - Require `ORDERFLOW_PERF_ENV=isolated`, `ORDERFLOW_PERF_ALLOW_DESTRUCTIVE=true`, and `ORDERFLOW_CHAOS_ALLOW=true` for chaos execution.
   - Verify live database identity marker, simulator `/control/identity`, Redis queue namespace, and Docker Compose project/service labels and container environment variables before destructive actions.
   - Enforce an exclusive experiment lock and guarantee cleanup in `finally` blocks.
2. **Authoritative backlog drain and terminal-state verification (`infra/performance/scripts/verify-invariants.mjs`, `run-k6.mjs`):**
   - Partition outbox work into active/overdue states (`due`, `backoff`, `dispatching`, `dispatched_due`, `processing`, `lease_expired`) versus future-scheduled work (`outbox_scheduled`, `pending_checkouts_future`, `payments_awaiting_future`).
   - Require drainage completion when requested and inspect dead letters, unresolved failed refunds, exhausted provider events, and review-required records against explicit per-experiment terminal expectations.
3. **Separate outbox dispatch and recovery observability (`outbox-relay.service.ts`, `inbox.service.ts`, `telemetry.metrics.ts`, `worker-telemetry.service.ts`):**
   - Emit `orderflow.outbox.early_dispatches` for future-scheduled deliveries, `orderflow.outbox.dispatch.latency` strictly for eligible first-attempt dispatches, `orderflow.outbox.dispatch_recovery.latency` for retries/repairs, `orderflow.outbox.oldest_overdue_age` for overdue deliveries, and `orderflow.outbox.end_to_end.latency` (`afterCommit`) for immediate deliveries.
   - Separate queue `enqueued` from fenced DB CAS `dispatched` and `stale` outcomes, and advance the delayed-job base timestamp by elapsed monotonic batch time.
4. **Bound health probes, Redis/DB connections, and shutdown (`health.service.ts`, `redis.module.ts`, `database.module.ts`, `api.bootstrap.ts`, `worker.bootstrap.ts`):**
   - Bound readiness checks (`2s` timeout) and coalesce concurrent readiness probes.
   - Enable `disableOfflineQueue: true` and bounded `connectTimeout`/`reconnectStrategy` on application Redis so rate limiting and auth throttling remain fail-closed without hanging.
   - Bound PostgreSQL pool `query_timeout` and add a bounded `15s` forced-shutdown timer in `api.bootstrap.ts` while avoiding duplicate Nest signal-hook races.

## Consequences

- Incomplete recovery, stale CAS races, and unexpected terminal failures fail closed.
- Healthy API liveness remains decoupled from dependency outages while readiness fails in bounded time.
- Normal PR CI remains deterministic and fast by executing unit, harness safety, and a single bounded `chaos:smoke` experiment against the isolated stack.
