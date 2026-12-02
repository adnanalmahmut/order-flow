# Runbook: Telemetry unavailable or stale

**Alerts:** `Worker telemetry missing` (no heartbeat for 2 m, including absent data), `API telemetry missing` (no API instance reporting for 2 m), `Backlog observation stale` (an expected source — `outbox`, `checkout`, `payments`, `invariants` — without a successful observation within 2 m, never successful, or absent).

Commerce processing never depends on telemetry. First establish whether the
application or only its telemetry is affected.

## Identify

1. Is the worker running? Check the orchestrator / process list and stdout logs (stdout logging continues without a Collector).
2. `pnpm worker:status` — PostgreSQL truth for backlog, independent of telemetry.
3. Is the API also missing? Dashboard `01`: *Running instances*.

## Inspect

- Worker stderr: `{"event":"telemetry_diagnostic","category":"export_failure",...}` lines (rate-limited, one per category per minute with `suppressedSinceLastReport`).
- Collector health: `pnpm observability:logs`; Grafana *Explore → Prometheus* `otelcol_receiver_refused_metric_points_total`, `otelcol_exporter_queue_size`.
- Stale backlog only: worker logs `backlog_observation_failed` with `source` and error class; `orderflow_backlog_observation_errors_total` by source.

```promql
time() - max by (instance) (orderflow_worker_heartbeat_seconds)
time() - max by (orderflow_backlog_source) (orderflow_backlog_observation_last_success_seconds)  # 0 = never succeeded
count(last_over_time(process_memory_usage_bytes{job="orderflow/orderflow-api"}[2m]))
sum by (orderflow_backlog_source) (rate(orderflow_backlog_observation_errors_total[5m]))
```

## Likely causes

| Signal | Cause |
| --- | --- |
| Worker down | crash/deploy; see [worker-stalled](./worker-stalled.md) |
| `export_failure` diagnostics | Collector unreachable, wrong `OTEL_EXPORTER_OTLP_ENDPOINT`, network policy |
| `OTEL_SDK_DISABLED=true` | telemetry turned off in that environment |
| Observation errors for one source | PostgreSQL errors or timeouts on that read-only query |
| `ORDERFLOW_BACKLOG_OBSERVER_ENABLED=false` everywhere | no designated observer |

## Recover safely

- Restore the Collector/backend; SDK queues are bounded and drop data after `OTEL_EXPORTER_OTLP_TIMEOUT`, so restarting the application is not required.
- Ensure at least one worker has the backlog observer enabled.
- Do not restart healthy workers only to restore telemetry unless the SDK is confirmed wedged.

## Verify

- Heartbeat age under 60 s; `last_success` age under 2 intervals for every source.
- Backlog alerts can be trusted again only after freshness recovers.
- Verified under isolated load: losing the OTLP collector keeps `/api/health/ready` at `200`, avoids request/worker blocking, and allows transactional commerce workflows to complete normally without restarting API or worker processes.
