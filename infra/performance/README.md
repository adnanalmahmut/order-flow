# OrderFlow Isolated Performance Benchmark Environment

Isolated, reproducible Docker Compose and k6 environment for measuring compiled API and worker runtimes against PostgreSQL 17, Redis 8, Nginx, and a shared remote simulated payment provider.

## Isolation & Safety Guarantees

- **Explicit opt-in:** All scripts require `ORDERFLOW_PERF_ENV=isolated` (defaulted in `infra/compose/.env.performance.example`). Destructive seed/reset scripts additionally require `ORDERFLOW_PERF_ALLOW_DESTRUCTIVE=true`.
- **Dedicated infrastructure:** Uses separate Compose project `orderflow-performance`, dedicated volumes (`perf-postgres-data`, `perf-redis-data`), non-default loopback ports (`55432` Postgres, `56379` Redis, `4100` Nginx LB, `4195` payment simulator), and isolated queue prefix `orderflow_perf_q`.
- **Fail-closed target checks:** Refuses non-local hosts, loopback port `5432` (dev Postgres), loopback port `6379` (dev Redis), non-`order_flow_perf*` database names, databases lacking the `orderflow:perf:isolated:v1` comment marker, and unverified payment simulator instances.
- **No simulator control on public API:** Simulator `/control/*` endpoints exist only on `perf-payment-sim` (port `4195`) and are never proxied through `perf-lb` or `perf-api`.

## Quick Start

```bash
# Build runtime image from HEAD (or pass --ref v0.6.0-observability)
pnpm perf:build

# Start isolated stack (Postgres 17, Redis 8, payment simulator, migrations, API, worker, Nginx LB)
pnpm perf:up

# Seed smoke dataset and run authenticated end-to-end k6 smoke suite
pnpm perf:smoke

# Verify normal production rate-limit policy (THROTTLE_LIMIT=100 -> HTTP 429)
pnpm perf:rate-limit

# Clean teardown (removes perf containers and volumes only)
pnpm perf:clean
```

## Chaos & Recovery Verification

Destructive chaos experiments require an additional explicit opt-in (`ORDERFLOW_CHAOS_ALLOW=true`) and verify live Compose container labels, database identity, Redis queue namespace, and payment simulator identity before injecting any fault:

```bash
ORDERFLOW_PERF_ENV=isolated \
ORDERFLOW_PERF_ALLOW_DESTRUCTIVE=true \
ORDERFLOW_CHAOS_ALLOW=true \
pnpm chaos:smoke

# Run Stage 02 infrastructure & distributed recovery suite (2 API + 2 Worker + separated Redis domains)
ORDERFLOW_PERF_ENV=isolated \
ORDERFLOW_PERF_ALLOW_DESTRUCTIVE=true \
ORDERFLOW_CHAOS_ALLOW=true \
pnpm chaos:infra

# Run Stage 03 payment provider fault & financial resilience suite
ORDERFLOW_PERF_ENV=isolated \
ORDERFLOW_PERF_ALLOW_DESTRUCTIVE=true \
ORDERFLOW_CHAOS_ALLOW=true \
pnpm chaos:payments

# Run Stage 04 baseline + combined faults + LGTM collector outage + PG backup/restore drill
ORDERFLOW_PERF_ENV=isolated \
ORDERFLOW_PERF_ALLOW_DESTRUCTIVE=true \
ORDERFLOW_CHAOS_ALLOW=true \
pnpm chaos:verify

# Run genuine persistent-state endurance campaign (default: --mode persistent, --duration-minutes 60)
# Use --mode independent to re-seed cleanly between cycles
ORDERFLOW_PERF_ENV=isolated \
ORDERFLOW_PERF_ALLOW_DESTRUCTIVE=true \
ORDERFLOW_CHAOS_ALLOW=true \
pnpm chaos:endurance -- --mode persistent --duration-minutes 10
```

Set `PERF_RELIABILITY=true` when using `pnpm perf:up` / `pnpm perf:config` to start an isolated `perf-queue-redis` instance (`QUEUE_REDIS_URL`) separate from application Redis (`REDIS_URL`).

## Datasets & Deterministic Seeding

`ORDERFLOW_PERF_ENV=isolated ORDERFLOW_PERF_ALLOW_DESTRUCTIVE=true pnpm perf:seed --dataset <name> --seed <int>`

| Dataset | Stores | Categories | Products | Customers | Historical Checkouts | Flash-Sale Stock |
| --- | --- | --- | --- | --- | --- | --- |
| `smoke` | 3 | 4 | 18 (+1 flash) | 20 | 10 | 100 |
| `standard` | 12 | 12 | 240 (+1 flash) | 250 | 500 | 100 |
| `large-catalog` | 50 | 30 | 10,000 (+1 flash) | 500 | 15,000 | 100 |
| `flash-sale` | 2 | 2 | 10 (+1 flash) | 1,050 | 0 | 100 |

Manifests and raw run outputs are written under `.perf-results/` (gitignored).

## Reproducing the `v0.6.0-observability` Baseline

```bash
node infra/performance/scripts/build-runtime.mjs --ref v0.6.0-observability
PERF_RUNTIME_IMAGE=orderflow-perf-runtime:v0.6.0-observability pnpm perf:up
PERF_RUNTIME_IMAGE=orderflow-perf-runtime:v0.6.0-observability pnpm perf:smoke
```

## Rate-Limit Profiles

- `benchmark` (default in `.env.performance.example`): `THROTTLE_LIMIT=100000` per `60000ms`, `BETTER_AUTH_RATE_LIMIT_ENABLED=false` so capacity tests measure application throughput rather than limiter rejections.
- `normal`: `THROTTLE_LIMIT=100` per `60000ms`, `BETTER_AUTH_RATE_LIMIT_ENABLED=true`, verified by `pnpm perf:rate-limit`.

## Optional Observability Integration

If the local LGTM stack (`pnpm observability:up`) is running, set `PERF_OBSERVABILITY=true` when starting the performance stack to ship OTLP metrics, traces, and logs to `lgtm:4318`.
