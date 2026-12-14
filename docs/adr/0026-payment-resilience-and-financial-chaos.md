# ADR 0026: Payment Resilience, Stateful Fault Simulation, and Financial Audit

- **Status:** Accepted
- **Date:** 2026-12-02

## Context

Payment resilience verification checks that OrderFlow preserves financial invariants under provider outages, ambiguous `timeout_after`/`drop_after` mutations, capture-vs-expiration races, concurrent capture processing, circuit-breaker tripping, retry-budget protection during local circuit rejection, and simulator container restarts without modifying application business logic or adding production chaos hooks.

## Decision

1. **Extend the Isolated Payment Simulator (`infra/performance/simulator/server.mjs`):**
   - Add per-route deterministic fault plans (`POST /control/faults`, `/control/faults/clear`) supporting `drop_before`, `drop_after`, `timeout_before`, `timeout_after`, `unavailable`, `delayed_result`, and `terminal_error`.
   - Add before/after deterministic barriers (`POST /control/barriers`, `/control/barriers/:id/release`, `GET /control/barriers`) with bounded safety timeouts.
   - Expose full state inspection (`GET /control/state`) separating HTTP call attempts, idempotent replays (`idempotentReplays`), and committed mutations (`mutations`), plus optional atomic file persistence via `SIM_STATE_FILE` (wired to named volume `perf-sim-data` in `compose.reliability.yaml`).
2. **1-to-1 PostgreSQL-to-Simulator Financial Audit (`infra/performance/scripts/verify-invariants.mjs`):**
   - Add `evaluateFinancialAuditWithPool` verifying 1-to-1 alignment between non-seed simulator intents/refunds and PostgreSQL `payments`/`payment_refunds` rows on identifiers, amounts, currencies, and capture/refund statuses.
   - Integrate the audit directly into `runChaosExperiment` (`lib/chaos.mjs`).
3. **Deterministic Multi-Process Integration & Compose Chaos Suites:**
   - Add `apps/api/test/integration/payment-resilience.integration.spec.ts` covering `drop_before`/`drop_after`/`timeout_after` ambiguity across `create_intent`, `cancel_intent`, and `create_compensating_refund`, expired replay windows, barrier-enforced capture-vs-expiration races, concurrent dual-worker capture deduplication, out-of-order/duplicate webhooks, circuit-breaker state transitions without burning retry budgets on `PROVIDER_CIRCUIT_OPEN`, and exhausted event isolation.
   - Add Compose payment chaos experiments (`infra/performance/experiments/payment-resilience.mjs`, `pnpm chaos:payments`) covering sustained `503` outages, ambiguous `timeout_after`/`drop_after` injections, latency degradation, and stateful simulator container restarts.

## Consequences

- Provider-side fault plans and barriers live exclusively in isolated test fixtures and the test-only simulator container; production API/worker runtimes carry zero chaos switches.
- Every chaos report includes 1-to-1 PostgreSQL-to-simulator financial audit parity alongside idempotent replay and mutation counts.
