# OrderFlow Reliability & Chaos Verification Report (`v0.8.0-reliability`)

This report records empirical results from isolated chaos experiments, integration resilience suites, logical PostgreSQL backup/restore verification, and periodic-fault endurance testing executed against the isolated Compose environment (`ORDERFLOW_PERF_ENV=isolated`, `ORDERFLOW_PERF_ALLOW_DESTRUCTIVE=true`, `ORDERFLOW_CHAOS_ALLOW=true`) on a `2 API + 2 Worker` topology (`PERF_API_DB_POOL_MAX=12`, `PERF_WORKER_DB_POOL_MAX=8`).

## 1. Healthy Baseline (`2 API + 2 Worker`, `mixed-commerce`)

- **Throughput:** `16.0` workflows/s (`30.8` HTTP reqs/s, `160` iterations, `20` checkouts), `0` failed checks, `0` dropped iterations.
- **Latency:** HTTP avg `11.39 ms`, p95 `21.72 ms`, p99 `54.14 ms`; workflow p95 `77.15 ms`; checkout p95 `30.25 ms`; backlog drain `13 ms`.

## 2. Infrastructure & Distributed Recovery (`pnpm chaos:infra`)

| Experiment | Fault Duration | Healthy Resumed | Backlog Drained | Errors During Fault | Outcome |
| --- | --- | --- | --- | --- | --- |
| `api-graceful-single-loss` | `4,367 ms` | `4,925 ms` | `5,809 ms` | `2` | Passed |
| `api-abrupt-single-loss` | `6,243 ms` | `5,906 ms` | `5,936 ms` | `12` | Passed |
| `api-total-outage` | `3,414 ms` | `6,453 ms` | `6,484 ms` | `112` | Passed |
| `worker-graceful-single-loss` | `4,588 ms` | `197 ms` | `5,309 ms` | `0` | Passed |
| `worker-abrupt-single-loss` | `4,271 ms` | `207 ms` | `5,691 ms` | `0` | Passed |
| `worker-total-outage` | `4,907 ms` | `357 ms` | `5,454 ms` | `0` (max backlog `81`) | Passed |
| `postgres-restart-recovery` | `4,533 ms` | `801 ms` | `866 ms` | `0` (probe only) | Passed |
| `queue-redis-outage` | `4,617 ms` | `354 ms` | `5,899 ms` | `0` (max backlog `37`) | Passed |
| `queue-redis-data-loss` (`FLUSHDB`) | `1,002 ms` | `0 ms` | `8,748 ms` | `0` | Passed |
| `app-redis-outage` (`normal` rate limits) | `3,468 ms` | `1,247 ms` | `1,289 ms` | Fail-closed (`503` ready, `>=500` throttled/auth) | Passed |

Additional deterministic multi-process integration guarantees verified in `apps/api/test/integration/infrastructure-chaos.integration.spec.ts` (`5/5` passed):
- Application Redis outage fails closed on rate-limited/auth endpoints while keeping `/api/health/live=200` and queue Redis processing isolated.
- Compiled workers complete in-flight jobs on `SIGTERM`, fence stale leases, reconstruct missing or retained BullMQ jobs from PostgreSQL, bound `pg.Pool` exhaustion/connection termination and `SERIALIZABLE` retries, isolate poison messages, and preserve `review_required` & exhausted attempt counts across DLQ replay.

## 3. Payment Provider Resilience & Financial Audit (`pnpm chaos:payments`)

| Experiment | Fault Duration | Backlog Drained | Simulator Faults / Replays | 1-to-1 PG-to-Simulator Audit | Outcome |
| --- | --- | --- | --- | --- | --- |
| `payment-sim-outage-recovery` | `2,788 ms` | `32,445 ms` | `14` `503`s | `38/38` intents, `0` failures | Passed |
| `payment-sim-ambiguous-mutations` | `4,005 ms` | `20,227 ms` | `2` `timeout_after`, `2` `drop_after`, `4` replays | `28/28` intents, `0` failures | Passed |
| `payment-sim-slow-degradation` | `3,507 ms` | `20,334 ms` | `1200ms ± 300ms` latency | `27/27` intents, `0` failures | Passed |
| `payment-sim-restart-recovery` | `2,855 ms` | `30,876 ms` | `perf-payment-sim` restart (`SIM_STATE_FILE`) | `38/38` intents, `0` failures | Passed |

Additional deterministic guarantees verified in `apps/api/test/integration/payment-resilience.integration.spec.ts` (`3/3` passed):
- Transport `drop_before`, `drop_after`, and `timeout_after` across `create_intent`, `cancel_intent`, and `create_compensating_refund` recover via idempotency keys with zero duplicate provider mutations, while expired replay windows escalate to `review_required`.
- HTTP-barrier capture-vs-expiration races trigger compensating refunds without losing customer funds; concurrent workers apply captures once; duplicate and out-of-order failed webhooks never downgrade confirmed state.
- Circuit breaker trips on transient outages without burning retry budgets during `PROVIDER_CIRCUIT_OPEN` deferrals, ignores `422` business errors, probes safely through `half_open`, and isolates exhausted provider events.

## 4. Combined Faults, Collector Outage, Backup Drill & Endurance (`pnpm chaos:verify`, `pnpm chaos:endurance`)

### Combined Faults & Telemetry Collector Outage

| Experiment | Fault Duration | Healthy Resumed | Backlog Drained | 1-to-1 Financial Audit | Outcome |
| --- | --- | --- | --- | --- | --- |
| `combined-worker-kill-and-queue-flush` | `3,240 ms` | `139 ms` | `5,967 ms` | `6/6` intents, `0` failures | Passed |
| `combined-api-kill-and-payment-outage` | `3,805 ms` | `3,908 ms` | `29,325 ms` | `40/40` intents, `0` failures | Passed |
| `combined-worker-kill-and-payment-ambiguous` | `3,768 ms` | `155 ms` | `17,894 ms` | `32/32` intents, `0` failures | Passed |
| `combined-telemetry-collector-outage` (`lgtm` stopped) | `9,668 ms` | `399 ms` | `2,476 ms` | `6/6` intents, `0` errors | Passed |

### Logical PostgreSQL Backup & Restore Drill

- Tool: `pg_dump --format=custom` -> isolated temporary DB `order_flow_perf_restore_drill` via `pg_restore --exit-on-error`.
- Parity across all 15 commerce, reservation, payment, and messaging tables (`stores`: 3, `products`: 19, `checkouts`: 42, `payments`: 39, `payment_gateway_operations`: 32, `outbox_events`: 32, `outbox_deliveries`: 32, etc.): `0` mismatches, `evaluateInvariantsWithPool` passed (`0` failures).

### Periodic-Fault Endurance Soak

- Executed a `5.13`-minute (`12`-cycle) continuous periodic fault rotation (`worker-abrupt-single-loss`, `queue-redis-data-loss`, `payment-sim-ambiguous-mutations`, `api-graceful-single-loss`, `payment-sim-outage-recovery`) via `pnpm chaos:endurance -- --duration-minutes 5` (the script defaults to `60` minutes for full extended soak runs).
- **Results:** `12/12` cycles passed (`failedCycles: 0`), `0` dead-lettered deliveries, `0` unexpected `review_required` rows, `0` ungranted DB locks, PostgreSQL connections bounded (`11`–`22`), API memory bounded (`112.0 MiB` -> `121.2 MiB`), worker memory bounded (`81.29 MiB` -> `79.23 MiB`), app Redis steady (`1.06 MB`), and `financialAuditPassed: true` on every cycle.

## 5. Recovery Objectives Evaluation & Recorded Discrepancies

| Domain | Provisional Objective | Observed Worst Case | Status |
| --- | --- | --- | --- |
| API readiness after single/total process recovery | `<= 15,000 ms` | `6,453 ms` | Met |
| Worker recovery & backlog drain | `<= 60,000 ms` | `5,691 ms` | Met |
| Queue/App Redis recovery & drain | `<= 90,000 ms` | `8,748 ms` | Met |
| PostgreSQL restart recovery & drain | `<= 60,000 ms` | `866 ms` | Met |
| Payment outage / ambiguous / restart drain | `<= 60,000 ms` | `32,445 ms` | Met |
| Combined faults drain | `<= 90,000 ms` | `29,325 ms` | Met |
| Collector outage impact | Readiness stays `200`, `0` checkout errors | `0` errors (`2,476 ms` drain) | Met |
| Financial invariant & duplicate violations | `0` | `0` | Met |

Recorded operational nuances:
1. Under Nginx passive healthchecks (`proxy_next_upstream off`, `max_fails=1 fail_timeout=5s`, `proxy_connect_timeout 2s`), an abruptly `SIGKILL`ed API replica returns transient `502`/`504` responses to in-flight clients until the `<=2s` connect timeout triggers passive eviction; clients recover safely via `Idempotency-Key` retries without hidden proxy replay.
2. Un-polled simulator captures triggered inside `mixed-commerce` remain safely scheduled as `payments_awaiting_future` until `next_reconcile_at` expires (`full-purchase` polling and payment chaos runs verify full capture application immediately).
3. Local endurance verification ran `5.13` minutes (`12` fault cycles); extended `60`-minute runs are configured via `.github/workflows/chaos-verification.yml` or `pnpm chaos:endurance -- --duration-minutes 60`.
