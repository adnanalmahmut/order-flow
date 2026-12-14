# OrderFlow Performance & Load Testing Documentation

This directory captures reproducible benchmark infrastructure, workload definitions, and historical pre-refactoring reports (`baseline-v0.6.0.md`, `optimization-stage03.md`, and `scaling-and-verification.md`) recorded against earlier release tags and build stages rather than the current refactored `main` codebase.

## Documents

- [Harness Setup & Safety Guide](../../infra/performance/README.md) — Isolated Compose environment, fail-closed safety guards, and rate-limit configuration.
- [Workload Catalog & Dataset Profiles](./workloads.md) — All k6 scenarios (`smoke`, `rate-limit-policy`, `public-browse`, `catalog-search`, `authenticated-reads`, `cart-and-quote`, `single-store-checkout`, `multi-store-checkout`, `full-purchase`, `idempotency-replay`, `flash-sale`, `duplicate-provider-events`, `checkout-expiration-burst`, `mixed-commerce`, `spike-commerce`) and seeded dataset profiles.
- [Baseline Measurements (`v0.6.0-observability`)](./baseline-v0.6.0.md) — Unmodified baseline throughput, tail latency, pool/lock diagnostics, and bottleneck identification.
- [Query & Concurrency Optimization Report](./optimization-stage03.md) — PostgreSQL `EXPLAIN (ANALYZE, BUFFERS)`, locking/isolation strategy experiment, runtime pool/concurrency tuning, telemetry overhead measurement, and BEFORE/AFTER results.
- [Scaling & Verification Report](./scaling-and-verification.md) — Fixed-budget and added-capacity scaling matrices (`1+1`, `2+1`, `2+2`, `2+4`), sustainable capacity, breakpoint exploration, spike recovery, 15-minute endurance soak, final flash-sale/invariant evidence, and SLO scorecard.

## Quick Commands

```bash
pnpm perf:build            # Build compiled API/worker runtime Docker image
pnpm observability:up      # Optional: start Grafana LGTM stack (Dashboard 07 receives k6 Prometheus RW)
ORDERFLOW_PERF_ENV=isolated pnpm perf:up
ORDERFLOW_PERF_ENV=isolated ORDERFLOW_PERF_ALLOW_DESTRUCTIVE=true pnpm perf:smoke
ORDERFLOW_PERF_ENV=isolated pnpm perf:verify-invariants
ORDERFLOW_PERF_ENV=isolated ORDERFLOW_PERF_ALLOW_DESTRUCTIVE=true pnpm perf:scaling
ORDERFLOW_PERF_ENV=isolated ORDERFLOW_PERF_ALLOW_DESTRUCTIVE=true pnpm perf:verify-campaign
ORDERFLOW_PERF_ENV=isolated ORDERFLOW_PERF_ALLOW_DESTRUCTIVE=true pnpm perf:clean
```
