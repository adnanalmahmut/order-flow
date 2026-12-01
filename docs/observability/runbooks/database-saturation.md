# Runbook: Database saturation and slow checkout

**Alerts:** `Database pool saturation` (used/max > 85 % for 5 m), `Checkout latency high` (p95 > 500 ms for 10 m).

## Identify

- Dashboard `03 — Database & Redis`: pool connections, utilization, waiting requests, acquisition p95, operation p95, transaction retries.
- Dashboard `02 — HTTP API`: checkout creation p95, slowest routes.

## Inspect

```promql
max by (instance, job) (sum by (instance, job) (db_client_connection_count{db_client_connection_state="used"}) / sum by (instance, job) (db_client_connection_max))
sum by (job, instance) (db_client_connection_pending_requests)
histogram_quantile(0.95, sum by (le, job) (rate(orderflow_db_pool_acquire_duration_seconds_bucket[5m])))
histogram_quantile(0.95, sum by (le, db_operation_name) (rate(db_client_operation_duration_seconds_bucket{db_system_name="postgresql"}[5m])))
sum by (orderflow_db_scope, orderflow_db_retry_reason) (rate(orderflow_db_transaction_retries_total[5m]))
```

- Tempo: slow `POST /api/v1/checkouts` traces; compare `pg-pool.connect` (waiting for a connection) with `pg.query` durations and `db.transaction` retry events.
- PostgreSQL: `SELECT state, wait_event_type, count(*) FROM pg_stat_activity GROUP BY 1, 2;` and long-running transactions (`now() - xact_start`).

## Likely causes

| Signal | Cause |
| --- | --- |
| High acquisition time, low query time | pool too small for load, or connections held by slow transactions |
| High query time, lock waits | lock contention (hot inventory rows, serialization retries) |
| Retries rising, `exhausted` > 0 | contention beyond 3 attempts; clients get 409 |
| Worker pool saturated | backlog processing bursts; worker pool is separate (`WORKER_DATABASE_POOL_MAX`) |

## Recover safely

- Terminate only clearly stuck idle-in-transaction sessions (`pg_terminate_backend`) after confirming they belong to a crashed process.
- Reduce worker concurrency (`QUEUE_CONCURRENCY`) temporarily to protect API traffic; durable work waits in PostgreSQL.
- Increase `DATABASE_POOL_MAX` only within PostgreSQL `max_connections` across all instances.
- Never disable serializable retries or uniqueness constraints.

## Verify

- Utilization below 85 %, waiting requests near 0, acquisition p95 in single-digit ms.
- Checkout p95 under 500 ms (objective 300 ms).
