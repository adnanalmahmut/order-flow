# OrderFlow Reliability & Chaos Verification Report (`v0.8.1-reliability`)

> **Historical report:** Recorded against tag `v0.8.1-reliability` prior to subsequent refactoring; not a measurement of the current `main` branch.

This report records empirical results from hardened chaos verification, bidirectional PostgreSQL-to-simulator financial audits, MVCC-snapshot logical backup/restore verification, and persistent-state endurance testing executed against the isolated Compose environment (`ORDERFLOW_PERF_ENV=isolated`, `ORDERFLOW_PERF_ALLOW_DESTRUCTIVE=true`, `ORDERFLOW_CHAOS_ALLOW=true`) on a `2 API + 2 Worker` topology (`PERF_API_DB_POOL_MAX=12`, `PERF_WORKER_DB_POOL_MAX=8`).

Acceptance requires phase-bucketed k6 timeline validation (`preFault`, `faultActive`, `postRecovery`), verified overlap between injected faults and live traffic, separate `readiness` and `stableService` (3 consecutive `/api/health/ready=200` + authenticated checkout workflow) recovery checks, tracked pre-fault checkout survival, strict PostgreSQL-to-simulator bidirectional parity, and explicit reporting of `pending_reconciliation` vs `fully_recovered` financial states.

## 1. Healthy Baseline (`2 API + 2 Worker`, `mixed-commerce`)

- **Throughput:** `16.1` workflows/s (`31.1` HTTP reqs/s, `161` iterations, `20` checkouts), `0` failed checks, `0` dropped iterations.
- **Latency:** HTTP avg `10.44 ms`, p95 `20.31 ms`, p99 `62.12 ms`; workflow p95 `77.00 ms`; checkout p95 `29.00 ms`; backlog drain `15 ms`.

## 2. Infrastructure & Distributed Recovery (`pnpm chaos:infra`)

| Experiment | Fault Duration | Readiness / Stable Service | Backlog Drained | Pre / Fault / Post Req Failures | Financial State | Outcome |
| --- | --- | --- | --- | --- | --- | --- |
| `api-graceful-single-loss` | `4,267 ms` | `3,850 ms` / `4,586 ms` | `15,765 ms` | `0/107` · `12/191` · `0/179` | `4/4` (`pending_reconciliation`) | Passed |
| `api-abrupt-single-loss` | `4,690 ms` | `4,090 ms` / `4,832 ms` | `15,457 ms` | `0/107` · `2/216` · `0/167` | `2/2` (`fully_recovered`) | Passed |
| `api-total-outage` | `8,304 ms` | `6,196 ms` / `7,049 ms` | `11,748 ms` | `0/70` · `102/175` · `0/30` | `1/1` (`fully_recovered`) | Passed |
| `worker-graceful-single-loss` | `4,297 ms` | `154 ms` / `825 ms` | `11,749 ms` | `0/107` · `0/78` · `0/213` | `2/2` (`pending_reconciliation`) | Passed |
| `worker-abrupt-single-loss` | `4,264 ms` | `140 ms` / `802 ms` | `11,742 ms` | `0/105` · `0/81` · `0/212` | `3/3` (`pending_reconciliation`) | Passed |
| `worker-total-outage` | `4,812 ms` | `278 ms` / `972 ms` | `9,758 ms` | `0/132` · `0/164` · `0/288` (max backlog `69`) | `0/0` (`fully_recovered`) | Passed |
| `postgres-restart-recovery` | `3,920 ms` | `630 ms` / `1,332 ms` | `1,864 ms` | Authenticated probe only | `0/0` (`fully_recovered`) | Passed |
| `queue-redis-outage` | `4,433 ms` | `367 ms` / `1,089 ms` | `10,141 ms` | `0/100` · `0/116` · `0/224` (max backlog `36`) | `0/0` (`fully_recovered`) | Passed |
| `queue-redis-data-loss` (`FLUSHDB`) | `1,002 ms` | `0 ms` / `652 ms` | `13,027 ms` | `0/73` · `0/12` · `0/157` | `4/4` (`pending_reconciliation`) | Passed |
| `app-redis-outage` (`normal` rate limits) | `3,367 ms` | `1,293 ms` / `1,996 ms` | `2,523 ms` | Fail-closed probe (`503` ready, `>=500` throttled/auth) | `0/0` (`fully_recovered`) | Passed |

Additional deterministic multi-process integration guarantees verified in `apps/api/test/integration/infrastructure-chaos.integration.spec.ts` (`5/5` passed):
- Application Redis outage fails closed on rate-limited/auth endpoints while keeping `/api/health/live=200` and queue Redis processing isolated.
- Compiled workers complete in-flight jobs on `SIGTERM`, fence stale leases, reconstruct missing or retained BullMQ jobs from PostgreSQL, bound `pg.Pool` exhaustion/connection termination and `SERIALIZABLE` retries, isolate poison messages, and preserve `review_required` & exhausted attempt counts across DLQ replay.

## 3. Payment Provider Resilience & Strict Financial Audit (`pnpm chaos:payments`)

| Experiment | Fault Duration | Stable Service | Backlog Drained | Pre / Fault / Post Req Failures | Simulator Faults / Replays | Strict PG-to-Simulator Audit | Outcome |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `payment-sim-outage-recovery` | `3,504 ms` | `719 ms` | `44,186 ms` | `0/43` · `3/66` · `0/431` | `10` `unavailable` (`503`s) | `49/49` intents, `fully_recovered` | Passed |
| `payment-sim-ambiguous-mutations` | `4,003 ms` | `760 ms` | `44,156 ms` | `0/43` · `0/63` · `0/430` | `2` `timeout_after`, `2` `unavailable`, `2` `drop_after`, `4` replays | `50/50` intents, `fully_recovered` | Passed |
| `payment-sim-slow-degradation` | `3,504 ms` | `655 ms` | `20,714 ms` | `0/54` · `0/43` · `0/236` | `1200ms ± 300ms` latency | `27/27` intents, `fully_recovered` | Passed |
| `payment-sim-restart-recovery` | `2,811 ms` | `1,416 ms` | `43,356 ms` | `0/53` · `0/78` · `0/544` | `perf-payment-sim` restart (`SIM_STATE_FILE`) | `49/49` intents, `fully_recovered` | Passed |

Additional deterministic guarantees verified in `apps/api/test/integration/payment-resilience.integration.spec.ts` (`3/3` passed):
- Transport `drop_before`, `drop_after`, and `timeout_after` across `create_intent`, `cancel_intent`, and `create_compensating_refund` recover via idempotency keys with zero duplicate provider mutations, while expired replay windows escalate to `review_required`.
- HTTP-barrier capture-vs-expiration races trigger compensating refunds without losing customer funds; concurrent workers apply captures once; duplicate and out-of-order failed webhooks never downgrade confirmed state.
- Circuit breaker trips on transient outages without burning retry budgets during `PROVIDER_CIRCUIT_OPEN` deferrals, ignores `422` business errors, probes safely through `half_open`, and isolates exhausted provider events.

## 4. Combined Faults, Collector Outage, Backup Drill & Endurance (`pnpm chaos:verify`, `pnpm chaos:endurance`)

### Combined Faults & Telemetry Collector Outage

| Experiment | Fault Duration | Readiness / Stable Service | Backlog Drained | Pre / Fault / Post Req Failures | Strict PG-to-Simulator Audit | Outcome |
| --- | --- | --- | --- | --- | --- | --- |
| `combined-worker-kill-and-queue-flush` | `3,254 ms` | `158 ms` / `868 ms` | `12,824 ms` | `0/111` · `0/94` · `0/302` | `8/8` intents, `fully_recovered` | Passed |
| `combined-api-kill-and-payment-outage` | `3,826 ms` | `4,260 ms` / `4,909 ms` | `44,832 ms` | `0/42` · `7/74` · `0/378` | `48/48` intents, `fully_recovered` | Passed |
| `combined-worker-kill-and-payment-ambiguous` | `3,760 ms` | `215 ms` / `880 ms` | `45,410 ms` | `0/52` · `0/60` · `0/453` | `52/52` intents, `fully_recovered` | Passed |
| `combined-telemetry-collector-outage` (`lgtm` stopped) | `9,607 ms` | `274 ms` / `1,102 ms` | `6,588 ms` | `0/99` · `0/209` · `0/132` | `7/7` intents, `fully_recovered` | Passed |

### Logical PostgreSQL Backup & Restore Drill (MVCC Snapshot & Isolated Target)

- Verified source database and Compose target identities under an exclusive operation lock before dumping from an exported repeatable-read MVCC snapshot (`snapshotId: 00000022-00000008-1`) via `pg_dump --format=custom --snapshot=...` into a newly created unique restore database (`order_flow_perf_restore_drill_20261203001538_bbb2cb06`), failing closed without `DROP`/`rm` if target validation fails or the restore DB already exists.
- Restored database enforced `default_transaction_read_only = on` with `0` active external worker/application sessions while verifying exact parity across all `15` commerce, reservation, payment, and messaging tables (`stores`: `3`, `products`: `19`, `inventory_items`: `19`, `checkouts`: `64`, `store_orders`: `64`, `order_items`: `64`, `inventory_reservations`: `64`, `inventory_reservation_events`: `124`, `payments`: `59`, `payment_gateway_operations`: `52`, `outbox_events`: `54`, `outbox_deliveries`: `54`, `0` mismatches, `evaluateInvariantsWithPool` `0` failures).

### Persistent-State Endurance (`pnpm chaos:endurance -- --mode persistent --duration-minutes 10`)

- Executed `--mode persistent` with `standard` seeded once before Cycle 1, preserving PostgreSQL business data and simulator financial state across all cycles (rotating `PERF_CUSTOMER_OFFSET` slices and excluding unrelated DB/Redis resets while permitting explicit `queue-redis-data-loss` fault injections).
- **Duration breakdown:** `setupDurationMs: 22,523 ms` (`22.52 s`), `activeDurationMs: 603,982 ms` (`10.07 min` active soak), `cleanupDurationMs: 1,312 ms` (`1.31 s`), `totalWallClockMs: 627,817 ms`.
- **Results across `16` fault cycles (`worker-abrupt-single-loss`, `queue-redis-data-loss`, `payment-sim-ambiguous-mutations`, `api-graceful-single-loss`, `payment-sim-outage-recovery`):** `16/16` cycles passed (`failedCycles: 0`), `cumulativeMaxBacklog: 8`, DB size grew cleanly from `14,481,075` to `19,535,539` bytes (`+5,054,464` bytes), container memory remained bounded (`perf-api-1`: `113.6 -> 127.3 MiB`, `perf-api-2`: `112.6 -> 130.5 MiB`, `perf-worker-1`: `82.46 -> 88.15 MiB`, `perf-worker-2`: `78.52 -> 91.9 MiB`), app Redis steady at `1.01 MB`, PG connections `22`, `0` dead-lettered deliveries, `0` unexpected `review_required` rows, `0` ungranted locks, and `finalStrictReconciliation` passed (`346/346` PG-to-simulator intents, `pendingReconciliationCount: 0`, `678` confirmed checkouts / `678` captured & applied payments / `678` consumed reservations).

## 5. Recovery Objectives Evaluation & Recorded Discrepancies

| Domain | Provisional Objective | Observed Worst Case | Status |
| --- | --- | --- | --- |
| API readiness after single/total process recovery | `<= 15,000 ms` | `6,196 ms` readiness (`7,049 ms` stable service) | Met |
| Worker recovery & backlog drain | `<= 60,000 ms` | `11,749 ms` | Met |
| Queue/App Redis recovery & drain | `<= 90,000 ms` | `13,027 ms` | Met |
| PostgreSQL restart recovery & drain | `<= 60,000 ms` | `1,864 ms` | Met |
| Payment outage / ambiguous / restart drain | `<= 60,000 ms` | `44,186 ms` | Met |
| Combined faults drain | `<= 90,000 ms` | `45,410 ms` | Met |
| Collector outage impact | Readiness stays `200`, `0` checkout errors | `0` errors (`6,588 ms` drain) | Met |
| Financial invariant & duplicate violations | `0` | `0` | Met |

Recorded operational nuances:
1. Under Nginx passive healthchecks (`proxy_next_upstream off`, `max_fails=1 fail_timeout=5s`, `proxy_connect_timeout 2s`), an abruptly `SIGKILL`ed or gracefully stopped API replica returns bounded `502`/`504` responses to in-flight clients only inside the `faultActive` + grace window until passive eviction completes; `postRecovery` requests remain `0` errors across all experiments.
2. Under `mixed-commerce` workloads (`allowFutureReconcile: true`), simulator captures submitted shortly before shutdown remain explicitly reported as `pending_reconciliation` rather than `fully_recovered`, while payment fault suites, combined suites, and persistent endurance enforce strict final reconciliation (`pendingReconciliationCount: 0`).
3. Local persistent endurance ran for `10.07` minutes (`16` fault cycles); the script defaults to `--duration-minutes 60` (`--mode persistent`) and `.github/workflows/chaos-verification.yml` configures `timeout-minutes: 120` with `endurance_minutes` up to `90` for hosted runs.
