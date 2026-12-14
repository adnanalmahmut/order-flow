# ADR 0027: End-to-End Reliability Verification, Combined Chaos, and Operational Governance

- **Status:** Accepted
- **Date:** 2026-12-03

## Context

Earlier chaos tooling established isolated controls, infrastructure/Redis failure recovery, and payment simulator resilience. Combined reliability verification validates multi-domain failures under load, telemetry collector independence, PostgreSQL logical backup/restore parity, periodic-fault endurance, provisional recovery objectives, and CI workflow separation.

## Decision

1. **Combined-Fault and Collector-Outage Verification (`infra/performance/experiments/combined-chaos.mjs`, `run-stage04-campaign.mjs`):**
   - Execute concurrent worker `SIGKILL` + queue Redis `FLUSHDB`, API `SIGKILL` + payment simulator `503` outage, worker `SIGKILL` + ambiguous payment `timeout_after`/`drop_after`, and OTLP collector (`lgtm`) outage under `2 API + 2 Worker` mixed-commerce / full-purchase traffic.
   - Measure recovery latency and evaluate 1-to-1 PostgreSQL-to-simulator financial parity after drain.
2. **Logical Backup & Restore Verification (`infra/performance/scripts/pg-backup-restore-drill.mjs`):**
   - Verify `pg_dump --format=custom` / `pg_restore` against a separate temporary database (`order_flow_perf_restore_drill`) inside the isolated benchmark PostgreSQL instance, validating schema, row-count parity across commerce/payment/messaging tables, and `evaluateInvariantsWithPool` passage without modifying the source benchmark database.
3. **Periodic-Fault Endurance Campaign (`infra/performance/scripts/run-endurance-chaos.mjs`):**
   - Rotate infrastructure, queue, API, and payment fault experiments over configurable soak windows (`--duration-minutes`, default `60`, plus bounded CI/local runs) while recording container memory, PostgreSQL connections/locks, Redis memory, dead letters, `review_required` counts, and financial invariants per cycle.
4. **CI Separation & Operational Runbooks:**
   - Keep default PR CI (`ci.yml`) deterministic and fast with `pnpm perf:test` + isolated `pnpm chaos:smoke`.
   - Execute heavy multi-fault (`chaos:infra`, `chaos:payments`, `chaos:verify`, `chaos:endurance`) suites via on-demand `.github/workflows/chaos-verification.yml` (`workflow_dispatch`) and local verification, keeping raw outputs in `.perf-results/` (gitignored).

## Consequences

- Provisional recovery objectives (API readiness <= 15s, worker/payment drain <= 60s, Redis/combined drain <= 90s, telemetry recovery <= 30s, zero financial invariant violations) are verified automatically against measured campaign reports (`docs/reliability/chaos-verification-report.md`).
- Operational runbooks in `docs/observability/runbooks/` reflect verified distributed recovery procedures for queue Redis loss, circuit-breaker deferrals, worker `SIGKILL` fence recovery, and OTLP collector outages.
