# Runbook: Worker stalled or expirations overdue

**Alerts:** `Checkout expiration overdue` (lateness > 60 s), often with `Outbox backlog overdue` or `Worker telemetry missing`.

## Identify

- Dashboard `04 — Workers & Messaging`: queue occupancy, job outcomes, stalled jobs, worker utilization, loop durations/failures, checkout expirations overdue.
- `pnpm worker:status` — PostgreSQL view of due checkouts and payment work (no telemetry needed).

## Inspect

```promql
max(orderflow_checkout_expiration_oldest_overdue_age_seconds)
max by (messaging_destination_name, orderflow_queue_state) (orderflow_queue_jobs)
sum by (orderflow_worker_loop) (rate(orderflow_worker_loop_failures_total[5m]))
sum by (messaging_destination_name) (increase(orderflow_queue_job_stalled_total[15m]))
time() - max by (instance) (orderflow_worker_heartbeat_seconds)
```

- Tempo: `{ resource.service.name = "orderflow-worker" && name = "checkout.expire" }` and `worker.repair` spans for `checkout_repair`.
- Loki: `{service_name="orderflow-worker"} |= "worker_loop_failed"`, `queue_job_stalled`, `queue_redis_error`.

## Likely causes

| Signal | Cause |
| --- | --- |
| No heartbeat | worker processes down → [telemetry-unavailable](./telemetry-unavailable.md) if the process is actually up |
| `delayed` jobs high, nothing processed | queue Redis unreachable or workers not consuming |
| Stalls rising | handlers exceeding `QUEUE_LOCK_DURATION_MS`, event loop blocked |
| `checkout_repair` loop failing | PostgreSQL errors; see database runbook |

## Recover safely

- Restart workers (`SIGTERM`; graceful shutdown stops consuming new jobs and awaits active handlers within `WORKER_SHUTDOWN_TIMEOUT_MS`). Durable work stays in PostgreSQL; abrupt `SIGKILL` crashes release leases by TTL so surviving or restarted workers re-claim with incremented fence tokens and skip already-applied inbox/payment transitions cleanly.
- Restore queue Redis; deliveries stay `pending`/`due` in PostgreSQL and are re-dispatched with their stored trace context.
- Do not edit checkout rows manually; expiration releases inventory transactionally.

## Verify

- `orderflow_checkout_expiration_overdue` returns to 0, lateness p95 under 30 s.
- `pnpm worker:status` shows `dueCheckouts: 0`.
