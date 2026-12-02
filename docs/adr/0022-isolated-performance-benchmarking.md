# ADR 0022: Isolated Performance Benchmarking and k6 Telemetry Integration

- **Status:** Accepted
- **Date:** 2026-12-02

## Context

Validating OrderFlow throughput, latency, concurrency invariants, and scaling behavior requires a reproducible environment running compiled Node.js API and worker runtimes, PostgreSQL 17, Redis 8, a shared remote simulated payment gateway, an Nginx load balancer, and a pinned load generator (`k6`). Benchmarks must never run against development, staging, or production databases, must preserve normal rate-limiting policy behavior, and must feed Grafana dashboards without introducing unbounded metric cardinality.

## Decision

1. **Isolated Compose topology (`infra/compose/compose.performance.yaml`):**
   - Separate Compose project (`orderflow-performance`), dedicated Docker volumes (`perf-postgres-data`, `perf-redis-data`), explicit CPU/memory limits, isolated database (`order_flow_perf` on loopback `55432`), isolated Redis (`56379`, prefix `orderflow_perf_q`), isolated payment simulator (`orderflow-perf-sim-v1` on loopback `4195`), Nginx load balancer (`4100`), and pinned `grafana/k6:1.0.0`.
   - Benchmarks run compiled builds (`orderflow-perf-runtime`) with `NODE_ENV=development` on simulated payment mode plus `ORDERFLOW_PERF_ENV=isolated` explicit opt-in.
2. **Fail-closed target and reset safety (`infra/performance/lib/safety.mjs`):**
   - Benchmark scripts reject non-loopback target URLs, require explicit `ORDERFLOW_PERF_ALLOW_DESTRUCTIVE=true` for database wipes/seeds, and verify PostgreSQL database identity markers and simulator service identity before destructive operations or cleanup.
   - Simulator control endpoints (`/control/*`) remain restricted to the standalone simulator container and are never mounted on the OrderFlow HTTP API.
3. **Production rate limiting preserved with explicit benchmark mode:**
   - Normal application rate limiting remains intact; dedicated higher throttling budgets (`PERF_RATE_LIMIT_PROFILE=benchmark`) are configured explicitly via Compose environment variables for capacity tests, while `verify-rate-limit.mjs` verifies HTTP `429` enforcement under the normal policy.
4. **Prometheus Remote Write integration with bounded labels (`infra/compose/compose.performance.observability.yaml`, `infra/observability/grafana/generate.mjs`):**
   - When `PERF_OBSERVABILITY=true`, k6 pushes `k6_*` metrics over `experimental-prometheus-rw` to the local `grafana/otel-lgtm` stack using bounded labels (`scenario`, `workflow`, normalized route, outcome; never `runId`, customer IDs, or checkout IDs), rendered on Dashboard `07 — Performance & Load Testing`.

## Consequences

- Performance benchmarks are isolated from local development databases and repeatable from any tagged revision using `pnpm perf:build`, `pnpm perf:up`, `pnpm perf:seed`, and `pnpm perf:run`.
- Multi-instance API and worker scaling experiments test real Nginx round-robin distribution, cross-process BullMQ coordination, and PostgreSQL lock/pool behavior on commodity hardware.
- Short local benchmark runs and CI smoke checks validate regression safety and correctness invariants without asserting noisy shared-runner latency gates or claiming 30-day production SLO proof.
