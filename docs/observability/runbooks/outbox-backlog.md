# Runbook: Outbox backlog and dead letters

**Alerts:** `Outbox backlog overdue` (oldest eligible > 30 s for 2 m), `Dead-letter backlog` (> 0).

## Identify

- Dashboard `04 — Workers & Messaging`: outbox eligible / dead-lettered, oldest eligible delivery, dispatch latency p95, messaging events.
- `pnpm worker:status` and `pnpm messaging:dlq:list` — authoritative PostgreSQL view.

## Inspect

```promql
max(orderflow_outbox_eligible)
max(orderflow_outbox_oldest_eligible_age_seconds)
max(orderflow_outbox_dead_lettered)
sum by (orderflow_messaging_event) (rate(orderflow_messaging_events_total[5m]))
histogram_quantile(0.95, sum by (le) (rate(orderflow_outbox_dispatch_latency_seconds_bucket[5m])))
```

Always aggregate backlog gauges with `max` (every worker reports the same global value).

- Tempo: `{ name = "outbox.dispatch" && status = error }` — `orderflow.outbox.dispatch_outcome = "rescheduled"` means BullMQ enqueue failed. Each dispatch continues the trace of the request that published the event.
- Dead letters: `{ name = "inbox.process" && span.orderflow.inbox.outcome != "processed" }` and the `messaging.events{dead_lettered}` rate; `pnpm messaging:dlq:list` shows `last_error_code`.

## Likely causes

| Signal | Cause |
| --- | --- |
| `dispatch_failed` rising, eligible growing | queue Redis down or refusing writes |
| No `outbox.relay` spans, heartbeat missing | workers down |
| Eligible high, dispatch succeeding | relay batch too small for load (`OUTBOX_RELAY_BATCH_SIZE`, `OUTBOX_RELAY_INTERVAL_MS`) |
| Dead letters | consumer raised an unrecoverable error or exhausted `OUTBOX_MAX_PROCESS_ATTEMPTS` |

`orderflow_outbox_deliveries{orderflow_outbox_state}` separates `due`, `backoff`, `scheduled` (delayed job waiting for `available_at`), `in_flight`, `lease_expired` and `dead_lettered`. Only `due` work ages the alert; backoff and scheduled work never do. `lease_expired` with a growing `orderflow_outbox_oldest_expired_lease_age_seconds` means the repair loop is not running.

## Recover safely

- Restore queue Redis / workers. Pending deliveries stay durable in PostgreSQL (`outbox_deliveries`) and are re-enqueued automatically across restarts or complete queue-Redis data loss via `OutboxRelayService` and `repairExpiredLeases` — never hand-insert BullMQ jobs into Redis.
- Distinguish `redis` (`REDIS_URL` / security & rate-limit fail-closed store) from `queue_redis` (`QUEUE_REDIS_URL`): queue transport outages delay asynchronous dispatch without dropping synchronous HTTP writes into PostgreSQL.
- For dead letters: identify and fix the cause first (trace + `last_error_code`), then replay one delivery at a time with the audited CLI (`review_required` payments and exhausted operation retry counts are preserved across DLQ replay):

```bash
pnpm build
pnpm messaging:dlq:replay -- --delivery-id <uuid> --reason "<ticket and fix>" --actor "<name>"
```

  Replay creates a new generation and an immutable audit record; the inbox prevents double application.

## Verify

- `max(orderflow_outbox_oldest_eligible_age_seconds)` under 30 s; dispatch p95 under 5 s.
- `orderflow_outbox_dead_lettered` back to 0; an `outbox.replay` span with `replay_outcome = replayed` and a subsequent `inbox.process` with `processed`.
