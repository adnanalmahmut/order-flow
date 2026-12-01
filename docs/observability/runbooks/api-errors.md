# Runbook: API errors

**Alert:** `API error rate high` — 5xx ratio above 1 % for 5 minutes with at least 0.1 req/s.

## Identify

- Dashboard `02 — HTTP API`: *5xx by route*, *Status codes*.
- Dashboard `01 — System Overview`: availability, error ratio, instance count.
- Confirm it is server failures, not rejections: 4xx (business rejections) are excluded from the alert.

## Inspect

```promql
sum by (http_route) (rate(http_server_request_duration_seconds_count{job="orderflow/orderflow-api",http_response_status_code=~"5.."}[5m]))
sum by (instance) (rate(http_server_request_duration_seconds_count{job="orderflow/orderflow-api",http_response_status_code=~"5.."}[5m]))
```

- Tempo: `{ resource.service.name = "orderflow-api" && status = error && span.http.route != "" }`, or `span.orderflow.http.failure_class = "system"`.
- Open a failing trace: the child span with `error.type` (pg, redis, `payment.gateway.execute`, `db.transaction`) shows the failing dependency.
- Loki: `{service_name="orderflow-api"} | level = "50"` or by `requestId` from the client; follow `trace_id` to Tempo.

## Likely causes

| Signal | Cause |
| --- | --- |
| pg spans with `error.type`, pool utilization high | database saturation → [database-saturation](./database-saturation.md) |
| `db.transaction` with many retry events, 409 not 5xx | contention (expected 409s are not 5xx) |
| redis spans failing, `redis_client_errors_total` rising | application Redis unavailable (sessions, rate limiting) |
| One instance only | bad deploy or host problem on that instance |
| `AllExceptionsFilter` logs with `event` codes | application bug; see the logged code |

## Recover safely

- Roll back the latest deploy if errors started with it.
- Restore the failing dependency (PostgreSQL, Redis). The API does not depend on queue Redis or the payment provider for commits; checkout and cancellation still commit when BullMQ is down.
- Do not replay requests on behalf of clients; endpoints are idempotent by `Idempotency-Key` and clients retry.

## Verify

- 5xx ratio back under 1 %; alert resolves.
- `06 — SLO & Reliability`: burn rate (1 h) below 1.
