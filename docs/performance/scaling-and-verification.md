# OrderFlow Scaling Matrix & Verification Report

> **Historical measurement:** These results were captured against a pre-refactoring benchmark build (`orderflow-perf-runtime:stage04`) and are retained as historical evidence rather than measurements of the current `main` revision. Re-run the k6 harness to measure the current build.

## Environment & Test Allocation

- **Host:** Linux (`WSL2 6.18.58.1`), 4 vCPUs (Intel Core Ultra 7 155H), `9.7 GiB` RAM.
- **Runtime image:** `orderflow-perf-runtime:stage04` (compiled NestJS 12 ESM build on the isolated Docker Compose stack with the simulated payment provider).
- **Infrastructure containers:** PostgreSQL 17 (`1.0` vCPU, `1g`, `max_connections=100`), Redis 8 (`0.25` vCPU, `256m`, `noeviction`, `appendonly=yes`), Nginx `1.27` LB (`0.25` vCPU, `128m`), Simulated Payment Provider (`0.25` vCPU, `256m`, `15 ms` base latency), k6 `grafana/k6:1.0.0` (`1.0` vCPU, `512m`), paired with `grafana/otel-lgtm:0.41.0`.
- **Observability:** OpenTelemetry enabled (`OTEL_SDK_DISABLED=false`, `OTEL_TRACES_SAMPLER_ARG=0.1`) + k6 Prometheus Remote Write (`experimental-prometheus-rw` to `http://lgtm:9090/api/v1/write`) powering Grafana dashboard `07 — Performance & Load Testing`.

## 1. Scaling Matrix (`pnpm perf:scaling`)

Evaluated across `public-browse` (`200/s`), `mixed-commerce` (`60/s`, `--drain-backlog --verify-invariants`), and `full-purchase` (`8/s`, `--drain-backlog --verify-invariants`) on the `standard` dataset. Every invariant check passed (`invariantsPassed=true`) across all topologies.

### Matrix A — Fixed Total Resource Budget (`1.5` App vCPU, `1024 MiB` RAM, `24` App DB Connections)

| Topology | Allocation (API + Worker) | `public-browse @ 200/s` (req/s, p95, dropped) | `mixed-commerce @ 60/s` (wf/s, http p95, chk p95, dropped) | `full-purchase @ 8/s` (wf/s, http p95, chk p95, dropped) |
| --- | --- | --- | --- | --- |
| `fixed-1a-1w` | 1 API (`1.0c/512m/pool=16`) + 1 Wk (`0.5c/512m/pool=8/conc=10`) | `120.28/s`, `2478.9 ms`, `3367` | `55.09/s`, `1715.2 ms`, `1731.5 ms`, `204` | `5.20/s`, `3712.4 ms`, `3268.0 ms`, `115` |
| `fixed-2a-1w` | 2 API (`0.5c/256m/pool=8`) + 1 Wk (`0.5c/512m/pool=8/conc=10`) | `72.72/s`, `7688.1 ms`, `4100` | Setup timeout (`exit=107`, API event-loop `p99=434.6 ms` under `0.5c`) | `5.26/s`, `3696.3 ms`, `2917.2 ms`, `113` |
| `fixed-2a-2w` | 2 API (`0.5c/256m/pool=8`) + 2 Wk (`0.25c/256m/pool=4/conc=5`) | `104.92/s`, `3489.9 ms`, `3781` | `37.71/s`, `5700.0 ms`, `4703.0 ms`, `1049` | `5.23/s`, `2583.0 ms`, `2626.5 ms`, `114` |

**Finding (Matrix A):** Under a fixed `1.5` vCPU total budget, splitting 1 API (`1.0c/512m`) into 2 APIs (`0.5c/256m`) reduces single-request headroom and doubles fixed per-process Node.js/V8/OTel overhead, degrading throughput and triggering severe event-loop lag during scrypt sign-ins.

### Matrix B — Added Resource Capacity

| Topology | Allocation (API + Worker, Total) | `public-browse @ 200/s` (req/s, p95, dropped) | `mixed-commerce @ 60/s` (wf/s, http p95, chk p95, dropped) | `full-purchase @ 8/s` (wf/s, http p95, chk p95, dropped) |
| --- | --- | --- | --- | --- |
| `added-2a-1w` | 2 API (`0.75c/512m/p12`) + 1 Wk (`0.5c/512m/p8`) = `2.0c/1536m/32 conns` | `193.04/s`, `449.1 ms`, `687` | `43.06/s`, `4799.9 ms`, `4476.1 ms`, `593` | `6.31/s`, `860.3 ms`, `1436.4 ms`, `77` |
| **`added-2a-2w`** | 2 API (`0.75c/512m/p12`) + 2 Wk (`0.5c/512m/p8`) = `2.5c/2048m/40 conns` | **`200.04/s`, `59.2 ms`, `65`** | **`60.03/s`, `183.3 ms`, `368.6 ms`, `0`** | **`5.91/s`, `990.6 ms`, `1105.5 ms`, `91`** |
| `added-2a-4w` | 2 API (`0.75c/512m/p12`) + 4 Wk (`0.25c/256m/p6`) = `2.5c/2048m/48 conns` | `197.40/s`, `255.6 ms`, `342` | `60.03/s`, `370.4 ms`, `693.1 ms`, `0` | `5.69/s`, `2368.5 ms`, `2301.6 ms`, `99` |

- **Nginx load balancing verified:** Per-container CPU averaged `43.61%` vs `44.21%` on `public-browse-200` and `49.97%` vs `50.51%` on `mixed-commerce-60` across `perf-api-1` and `perf-api-2` in `added-2a-2w`.
- **Bottleneck shift at 4 workers (`added-2a-4w`):** Adding 2 more workers while sharing the 4-vCPU host increased background PG/Redis polling (`500 ms`–`2 s` loops across 4 worker processes) and CPU context switching, worsening HTTP p95 (`59.2 -> 255.6 ms`) and `full-purchase` (`990.6 -> 2368.5 ms`). `added-2a-2w` was selected for the final verification campaign.

## 2. Final Verification Campaign (`pnpm perf:verify-campaign`)

Executed on `added-2a-2w` with `PERF_OBSERVABILITY=true`:

### Smoke, Rate-Limit Policy & Sustainable Capacity (3 Comparable Runs)

| Profile | Runs | Throughput | HTTP p95 | Checkout p95 | Dropped | 5xx / Unexpected | Invariants |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `smoke` (2 VUs, 4 iters) | 1 | `5.53 req/s` (`0.12 wf/s`) | `163.6 ms` | — | `0` | `0` | Pass |
| `rate-limit-policy` (`THROTTLE_LIMIT=100/60s`) | 1 | `65.59 req/s` | `45.3 ms` | — | `0` | `30` HTTP `429` (`0` unexpected) | — |
| `public-browse @ 150/s` | r1 / r2 / r3 | `150.0 / 150.0 / 150.0 req/s` | `55.3 / 42.9 / 34.8 ms` | — | `104* / 0 / 0` | `0` | — |
| `mixed-commerce @ 40/s` | r1 / r2 / r3 | `40.0 / 40.0 / 40.0 wf/s` (`~69.2 req/s`) | `88.9 / 61.8 / 76.3 ms` | `282.1 / 128.4 / 184.8 ms` | `0 / 0 / 0` | `0 / 0 / 0` | Pass (all 3) |

*\*`r1` of `public-browse @ 150/s` experienced `104` warmup-transition dropped iterations immediately after stack recreation; warm runs `r2` and `r3` completed with `0` dropped iterations. Outbox eligible dispatch p95 measured `4.75 ms` across all three `mixed-commerce @ 40/s` runs.*

### Stress, Breakpoint & Spike Exploration

| Scenario | Target Rate | Achieved | HTTP p95 | Checkout p95 | Dropped | Unexpected Failures | Invariants | Finding |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `public-browse` | `250/s` | `244.48 req/s` | `296.9 ms` | — | `139` | `0` | — | Breaches `150 ms` read target |
| `public-browse` | `350/s` | `286.64 req/s` | `1021.5 ms` | — | `2147` | `1840` | — | Hard saturation / socket timeouts |
| `mixed-commerce` | `80/s` | `80.04 wf/s` (`143.0 req/s`) | `840.2 ms` | `1202.0 ms` | `0` | `0` | Pass | Sustained throughput, breaches `300 ms` checkout target |
| `mixed-commerce` | `110/s` | `70.48 wf/s` (`129.2 req/s`) | `4436.1 ms` | `3080.6 ms` | `1085` | `2` | Pass | Capacity knee exceeded (~`80–90 wf/s` ceiling on 2.5 app vCPU) |
| `single-store-checkout` | `20/s` | `20.00 wf/s` (`79.96 req/s`) | `194.5 ms` | `359.0 ms` | `0` | `2` | Pass | Exceeds `300 ms` checkout target; minor retry/pool contention |
| `single-store-checkout` | `35/s` | `23.12 wf/s` (`87.16 req/s`) | `4633.6 ms` | `2890.2 ms` | `345` | `191` | Pass | Write saturation ceiling around `20–23 checkouts/s` |
| `spike-commerce` | `15 -> 90 -> 15/s` | `37.25 wf/s` avg (`65.26 req/s`) | `781.5 ms` | — | `81` | `1` | Pass | Absorbed 6x burst and recovered cleanly to `15/s` baseline |

### Endurance Soak Test (`15m` Explicit Bounded Profile @ `25/s` `mixed-commerce`)

*Limitation notice: Executed an explicit `15m` (`900 s`) soak (`22,501` workflows, `39,800` HTTP requests, `2,206` checkouts) rather than >= `60m` due to single-host benchmark runtime constraints.*

- **Throughput & latency:** `25.001 wf/s` (`44.222 req/s`), `0` dropped iterations, `0` unexpected failures, `100%` check pass rate; HTTP `p95 = 55.80 ms` (`p99 = 107.90 ms`), checkout `p95 = 108.0 ms` (`p99 = 197.97 ms`), API event-loop max `p99 = 90.51 ms`, DB pool pending max `0`, DB tx retries `0`, outbox dispatch `p95 = 4.75 ms`.
- **Resource & queue stability across 17 samples (`t=0` -> `t=8m` -> `t=15m` -> `post-drain`):**
  - API max RSS: `178.5 -> 184.4 -> 174.3 -> 174.4 MiB` (max V8 heap `68.1 -> 79.4 -> 84.3 -> 83.9 MiB`, bounded/no monotonic leak).
  - Worker max RSS: `144.0 -> 151.6 -> 141.3 -> 140.4 MiB` (max V8 heap `57.7 -> 63.9 -> 62.8 -> 62.2 MiB`).
  - PostgreSQL size: `14.36 -> 23.07 -> 28.81 -> 29.49 MiB` (expected append-only order/payment/event growth); `0` deadlocks; Redis memory `1.49 -> 4.22 -> 5.86 -> 6.01 MiB`; BullMQ wait depth `0`, DLQ `0`, provider events pending `0`.
  - Post-soak drainage (`waitForBacklogDrain` on eligible/in-flight work): drained in `6 ms` (`remaining=0`), all DB invariants passed (`true`). *(Note: raw `outbox_deliveries.state IN ('pending','processing','dispatched')` count grew to `2,267` during the 15m run because created checkouts schedule future `checkout.expired.v1` deliveries due at the `15m` TTL).*

### Final Flash-Sale, Idempotency & Lifecycle Correctness

| Workload | Result | Throughput / Latency | Key Verification |
| --- | --- | --- | --- |
| `flash-sale` (`1,000 -> 100`, 50 VUs) | Pass | `117.94 req/s`, HTTP `p95=1287.1 ms`, chk `p95=1663.0 ms`, `0` dropped, `0` unexpected | Exact `100` held -> `100` consumed (`on_hand: 100 -> 0`, `reserved: 100 -> 0`), `900` expected `409` conflicts, capture+drain `20.07s` (`drain=13 ms`), 0 violations |
| `idempotency-replay` | Pass | `11.94 req/s`, HTTP `p95=371.7 ms`, `0` dropped, `0` errors | Duplicate keys replayed cleanly without duplicate checkouts |
| `multi-store-checkout @ 10/s` | Pass | `10.00 wf/s`, HTTP `p95=33.9 ms`, chk `p95=49.0 ms`, `0` dropped | Multi-store orders + atomic reservations verified (`invariantsPassed=true`) |
| `full-purchase @ 8/s` | Safety pass (target rate not met) | `6.13 wf/s` (`219.2 req/s`), HTTP `p95=195.6 ms`, chk `p95=465.1 ms`, `74` dropped, `0` errors | Functional safety and invariants passed (`drain=8 ms`, `invariantsPassed=true`, `0` errors), but `74` dropped iterations mean the `8/s` target arrival rate was not sustained |
| `duplicate-provider-events` (`20` payments, `160` dup events) | Pass | HTTP `p95=214.2 ms`, `0` errors | `duplicateConstraintBlocked=true`, `160` settled, `20` confirmed checkouts, `0` review_required |
| `checkout-expiration-burst` (`60` checkouts, `1m` TTL) | Pass | `6.61 wf/s`, HTTP `p95=442.9 ms` | Expiration lateness **`p95 = 1.891 s`**, `max = 1.902 s` (all 60 expired; `0` violations) |

## 3. Performance Objectives Scorecard (`added-2a-2w`)

*Short local benchmarks do not constitute proof of 30-day production SLO compliance; figures below reflect measured behavior under the isolated `2.5` app vCPU / `2048 MiB` Compose environment.*

| Objective | Target | Measured Evidence (Sustainable Profile: `150/s` browse, `40/s` mixed, `15m` soak, expiration burst) | Status |
| --- | --- | --- | --- |
| Public read HTTP p95 | `<= 150 ms` | `34.8–55.3 ms` (`150/s` browse); `61.8–88.9 ms` (`40/s` mixed) | **Met** (up to ~`150 req/s`; exceeds target by `250 req/s`) |
| Successful checkout creation p95 | `<= 300 ms` | `128.4–282.1 ms` (`40/s` mixed); `108.0 ms` (`15m @ 25/s` soak); `49.0 ms` (`multi-store @ 10/s`) | **Met** on sustainable `<= 40/s` mixed (exceeds at `20/s` pure single-store & `>= 60/s` mixed) |
| HTTP 5xx / unexpected failure rate | `<= 0.5%` | `0%` (`0` unexpected failures across all sustainable & soak runs) | **Met** |
| Eligible outbox dispatch p95 | `<= 5 s` | `0.00475 s` (`4.75 ms`) across sustainable, soak & scaling runs | **Met** |
| Checkout expiration lateness p95 | `<= 30 s` | `1.891 s` (`max = 1.902 s` across 60 expired checkouts) | **Met** |
| Dropped iterations (accepted normal profile) | `0` | `0` on warm `150/s` browse (`r2`, `r3`), `0` on all three `40/s` mixed runs, `0` on `15m` soak (`r1` of `150/s` had `104` cold-start drops) | **Met** (warm steady state) |
| Zero overselling / duplicate payment / refund / consumption | `0` | `0` across all PostgreSQL invariant audits (`flash-sale`, scaling, stress, spike, soak, lifecycle) | **Met** |

## 4. Telemetry & Known Limitations

- **Backlog metric fix:** `apps/api/src/modules/payments/payments.repository.ts` (`observeBacklog`) previously calculated `ev_oldest_due_s` without excluding rows under active worker leases (`event_claim_until > now`), potentially overstating scheduler lag while events were actively executing. Updated and regression-tested in `telemetry-metrics.integration.spec.ts` to match `ev_due`.
- **Single-host contention:** All services (`postgres`, `redis`, `perf-lb`, `perf-payment-sim`, `perf-api`, `perf-worker`, `perf-k6`, `lgtm`) compete for 4 host vCPUs; multi-host network hops and production-scale IOPS are not represented.
- **Simulated gateway:** Constant `15 ms` HTTP latency models happy-path network round-trips rather than external tail latency or webhook out-of-order jitter beyond `duplicate-provider-events`.
- **Soak duration:** Bounded at `15 minutes` rather than `60+ minutes`; sufficient to confirm flat heap/RSS plateaus and zero leakage across 22.5k iterations, not long-term PostgreSQL bloat/autovacuum behavior over multi-hour runs.
