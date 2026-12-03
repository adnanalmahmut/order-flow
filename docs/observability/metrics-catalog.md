# Metrics Catalog

All metrics are emitted through the OpenTelemetry Metrics API and exported over
OTLP. Application instruments are defined in
`apps/api/src/infrastructure/observability/telemetry.metrics.ts`; library
families are reused rather than duplicated. Prometheus names below are the
series produced by the bundled Collector/Prometheus translation (dots become
underscores, unit suffixes `_seconds`/`_bytes` and `_total` for counters are
added) and were verified against `grafana/otel-lgtm:0.41.0`.

Every series also carries `job` (`orderflow/orderflow-api` or
`orderflow/orderflow-worker`), `instance` (= `service.instance.id`),
`service_name`, `service_version` and `deployment_environment_name`.

**Label rule:** only bounded values (routes, operations, queues, providers,
outcomes). Unknown values collapse to `other`; library label values are
shape-validated (route templates, tokens) and non-conforming values are
dropped or collapsed to `_OTHER`. Unrouted requests use `http_route="(unrouted)"`. Entity identifiers never appear
as labels; `telemetry-metrics.integration.spec.ts` asserts this.

## HTTP (API)

| Prometheus series | Type | Labels | Source |
| --- | --- | --- | --- |
| `http_server_request_duration_seconds_{bucket,sum,count}` | Histogram | `http_request_method`, `http_route` (template), `http_response_status_code`, `error_type` (5xx only) | instrumentation-http; buckets 5 ms–10 s |
| `http_server_active_requests` | UpDownCounter | `http_request_method` | app middleware |
| `http_client_request_duration_seconds_*` | Histogram | method, status, `server_address` | outbound provider calls (OTLP exporter traffic excluded) |

Request and error rates are derived from the duration histogram's `_count`.
Health probes are not measured.

## Runtime (API and worker)

| Series | Source |
| --- | --- |
| `process_cpu_time_seconds_total{cpu_mode}` | app (`process.cpuUsage()`) |
| `process_memory_usage_bytes` (RSS) | app |
| `v8js_memory_heap_used_bytes{v8js_heap_space_name}` and heap space size/available/physical | instrumentation-runtime-node |
| `nodejs_eventloop_delay_{min,max,mean,stddev,p50,p90,p99}_seconds` (`nodejs_eventloop_delay_p99_seconds`), `nodejs_eventloop_utilization_ratio` | instrumentation-runtime-node (percentile gauges; reused instead of a second histogram) |
| `v8js_gc_duration_seconds_*{v8js_gc_type}` | instrumentation-runtime-node |

## PostgreSQL

| Series | Type | Notes |
| --- | --- | --- |
| `db_client_connection_count{db_client_connection_state=idle\|used}` | UpDownCounter | pool connections (instrumentation-pg) |
| `db_client_connection_max` | UpDownCounter | pool size |
| `db_client_connection_pending_requests` | UpDownCounter | waiting acquisitions |
| `orderflow_db_pool_acquire_duration_seconds_*{orderflow_runtime_role,orderflow_outcome}` | Histogram | time to obtain a pooled connection |
| `db_client_operation_duration_seconds_*{db_system_name="postgresql",db_operation_name,db_namespace}` | Histogram | per statement |
| `orderflow_db_transaction_retries_total{orderflow_db_scope,orderflow_db_retry_reason}` | Counter | `serialization_failure` / `deadlock` |
| `orderflow_db_transaction_failures_total{...}` | Counter | retries exhausted (409 returned) |

Pool utilization = `sum(db_client_connection_count{db_client_connection_state="used"}) / sum(db_client_connection_max)` per instance.

## Redis

| Series | Notes |
| --- | --- |
| `db_client_operation_duration_seconds_*{db_system_name="redis",db_operation_name,orderflow_redis_role="application"}` | node-redis native metrics (sessions, auth, rate limiting) |
| `redis_client_connection_count`, `db_client_connection_create_time_seconds_*`, `redis_client_errors_total` | node-redis native |
| `orderflow_queue_enqueue_duration_seconds_*{messaging_destination_name,orderflow_outcome}` | BullMQ enqueue against queue Redis (ioredis) |
| `orderflow_redis_connection_errors_total{orderflow_redis_role="queue"}` | ioredis connection errors |

## BullMQ and worker

| Series | Type | Notes |
| --- | --- | --- |
| `orderflow_queue_jobs{messaging_destination_name,orderflow_queue_state=waiting\|active\|delayed\|failed}` | Gauge | occupancy snapshot; `failed` = retained failed jobs. Global scope: aggregate with `max`. |
| `orderflow_queue_job_outcomes_total{messaging_destination_name,orderflow_queue_job_outcome=completed\|retried\|failed}` | Counter | per attempt (cumulative; do not confuse with the occupancy gauge) |
| `orderflow_queue_job_duration_seconds_*` | Histogram | handler time per attempt |
| `orderflow_queue_job_stalled_total` | Counter | stalled detections |
| `orderflow_queue_worker_active_jobs` / `orderflow_queue_worker_concurrency` | UpDownCounter / Gauge | utilization = active / concurrency |
| `orderflow_worker_loop_duration_seconds_*{orderflow_worker_loop,orderflow_outcome}` | Histogram | relay, repair, scheduler, observer passes |
| `orderflow_worker_loop_failures_total{orderflow_worker_loop}` | Counter | |
| `orderflow_worker_heartbeat_seconds` | Gauge | unix time of the last successful loop pass |

## Durable backlog (PostgreSQL-authoritative, worker)

Read-only observations every `ORDERFLOW_BACKLOG_OBSERVATION_INTERVAL_MS`
(default 20 s) using PostgreSQL time and partial indexes. States mirror how the
relay, repair loop and payment scheduler actually select work. Each count is
capped at `ORDERFLOW_BACKLOG_COUNT_CAP` (default 10 000); a capped count is a
lower bound flagged by `orderflow_backlog_capped`. Oldest ages come from
separate index-ordered lookups, so the cap never hides the oldest item; an age
is 0 when nothing is in that state.

Series are labelled `orderflow_observation_scope="global"`: every worker
reports the same value, so **aggregate with `max`, never `sum`**. A failed or
stale observation emits no data point (gauges use delta temporality), never a
zero. Set `ORDERFLOW_BACKLOG_OBSERVER_ENABLED=false` on replicas to keep a
single observer.

| Series | Meaning |
| --- | --- |
| `orderflow_outbox_deliveries{orderflow_outbox_state}` | `due` (`pending`, `next_attempt_at` reached — claimable now; future `available_at` work is dispatched early as a delayed job), `backoff` (`pending`, waiting for `next_attempt_at`), `scheduled` (`dispatched` delayed job before `available_at`), `in_flight` (live lease), `lease_expired` (repair-eligible), `dead_lettered` |
| `orderflow_outbox_eligible` | same as `state="due"` |
| `orderflow_outbox_oldest_eligible_age_seconds` | now − `next_attempt_at` of the oldest due delivery |
| `orderflow_outbox_oldest_overdue_age_seconds` | now − `available_at` of the oldest overdue unfinished delivery (future-scheduled deliveries excluded) |
| `orderflow_outbox_oldest_expired_lease_age_seconds` | now − `lease_until` of the oldest expired lease |
| `orderflow_outbox_dead_lettered` | unresolved dead letters |
| `orderflow_checkout_expiration_overdue` | `pending_payment` checkouts past `reservation_expires_at` |
| `orderflow_checkout_expiration_oldest_overdue_age_seconds` | lateness of the oldest overdue checkout |
| `orderflow_payment_operations{orderflow_payment_operation_state}` | `due`, `backoff` (retry delay), `in_flight` (live claim), `claim_expired` |
| `orderflow_payment_operations_pending` | sum of all operation states |
| `orderflow_payment_operations_overdue` | due for longer than two scheduler intervals, or claim expired that long |
| `orderflow_payment_operations_oldest_due_age_seconds` | age of the oldest due operation |
| `orderflow_payment_provider_events{orderflow_payment_event_state}` | `due`, `backoff`, `in_flight`, `review_required` |
| `orderflow_payment_provider_events_exhausted` | unresolved events whose attempt budget is exhausted (escalated to review on the next claim) |
| `orderflow_payment_provider_events_oldest_due_age_seconds` | age of the oldest due provider event |
| `orderflow_payment_review_required` | payments requiring review |
| `orderflow_refunds{orderflow_refund_state}` | unresolved refunds: `requested`, `processing`, `failed` (failed refunds are retried, not completed) |
| `orderflow_refund_pending` | `requested` + `processing` |
| `orderflow_refund_oldest_unresolved_age_seconds` | age of the oldest requested, processing or failed refund |
| `orderflow_invariant_unguarded{orderflow_invariant}` | 1 if the unique constraint guarding `duplicate_payment`, `duplicate_refund` or `duplicate_inventory_consumption` is missing/invalid |
| `orderflow_backlog_capped{orderflow_backlog_source,orderflow_backlog_metric}` | 1 when that count reached the cap |
| `orderflow_backlog_observation_last_success_seconds{orderflow_backlog_source}` | freshness for every expected source (`outbox`, `checkout`, `payments`, `invariants`); 0 if a source never succeeded |
| `orderflow_backlog_observation_errors_total{orderflow_backlog_source}` / `_duration_seconds_*` | collection health |

## Business transitions

Counted only after the PostgreSQL transaction commits (`afterCommit`),
never for idempotent replays or rolled-back/retried attempts. Telemetry is not
a ledger: reconcile financial totals from PostgreSQL.

| Series | Values |
| --- | --- |
| `orderflow_checkout_transitions_total{orderflow_transition}` | `created`, `confirmed`, `cancelled`, `expired` |
| `orderflow_inventory_outcomes_total{orderflow_outcome}` | `reserved`, `released`, `consumed` (committed); `rejected` (business decline per attempt) |
| `orderflow_payment_transitions_total{orderflow_transition,orderflow_payment_provider}` | `created`, `intent_created`, `captured`, `cancelled`, `applied`, `application_rejected`, `review_required` |
| `orderflow_payment_reconciliations_total{orderflow_outcome}` | `progressed`, `unchanged`, `failed` |
| `orderflow_refund_transitions_total{orderflow_transition}` | `requested`, `succeeded`, `failed` |
| `orderflow_gateway_calls_total{orderflow_payment_provider,orderflow_gateway_outcome}` | `success`, `timeout`, `failure`, `circuit_rejected` |
| `orderflow_gateway_call_duration_seconds_*` | provider latency (excludes local rejections) |
| `orderflow_payment_provider_events_escalated_total` | provider events escalated to review after exhausting their attempt budget |
| `orderflow_messaging_events_total{orderflow_messaging_event,orderflow_outbox_consumer}` | `enqueued`, `dispatched`, `dispatch_failed`, `processed`, `duplicate`, `stale`, `rescheduled`, `retry_scheduled`, `dead_lettered`, `replayed`, `repaired` |
| `orderflow_outbox_early_dispatches_total{orderflow_outbox_consumer}` | future-scheduled deliveries dispatched early as delayed jobs |
| `orderflow_outbox_dispatch_latency_seconds_*` | eligible first attempt → fenced dispatch (future-scheduled and retries excluded) |
| `orderflow_outbox_dispatch_recovery_latency_seconds_*` | retry/repair `next_attempt_at` → fenced dispatch |
| `orderflow_outbox_end_to_end_latency_seconds_*{orderflow_outbox_consumer}` | durable event `occurred_at` → committed consumer outcome (immediate deliveries only) |
| `orderflow_checkout_expiration_lateness_seconds_*` | deadline → committed expiration |

Payment `declined` outcomes from the provider are business results and appear
as `cancelled`/`application_rejected` transitions, while infrastructure
failures appear as gateway `timeout`/`failure`.

## Circuit breaker

| Series | Notes |
| --- | --- |
| `orderflow_gateway_circuit_state{orderflow_circuit_state}` | 1 for the current state (`closed`, `open`, `half_open`), observed from the breaker's existing `onTransition` callback |
| `orderflow_gateway_circuit_transitions_total{orderflow_circuit_from,orderflow_circuit_to}` | |
| `orderflow_gateway_circuit_rejections_total` | calls rejected locally |
| `orderflow_gateway_circuit_probes_total{orderflow_outcome}` | half-open probe results |
| `orderflow_gateway_circuit_open_duration_seconds_*` | time spent open |

The breaker reports `open → half_open` lazily (on the next admission check),
so the state gauge can show `open` until the next provider call attempt.

## k6 Load Generator Metrics (Performance Benchmarks Only)

Emitted only during isolated performance benchmarks when `PERF_OBSERVABILITY=true` via k6 `experimental-prometheus-rw` to `/api/v1/write`. Labels stay bounded (`scenario`, `workflow`, normalized `route`, `outcome`; never `runId`, customer IDs, or checkout IDs).

| Series | Purpose |
| --- | --- |
| `k6_http_reqs_total`, `k6_vus` | Offered/achieved HTTP request rate and active virtual users |
| `k6_http_req_duration_p95`, `k6_http_req_duration_p99`, `k6_http_req_failed_rate` | k6 end-to-end HTTP latency percentiles (ms) and failed request ratio |
| `k6_dropped_iterations_total` | Arrival-rate iterations dropped when VU capacity saturates |
| `k6_orderflow_workflow_iterations_total_total`, `k6_orderflow_workflow_duration_ms_p95` | Custom k6 business workflow counter and latency p95 |
| `k6_orderflow_checkout_success_total_total`, `k6_orderflow_checkout_duration_ms_p95` | Successful checkout workflow counter and checkout latency p95 |
| `k6_orderflow_unexpected_failures_total_total`, `k6_orderflow_business_conflicts_total_total`, `k6_orderflow_rate_limited_total_total` | Unexpected failures vs expected `409` conflicts vs `429` rate-limit responses |

## Production Collector receivers

The opt-in [production pipeline](../production/observability.md) adds:

| Series | Source and purpose |
| --- | --- |
| `httpcheck_status`, `httpcheck_tls_cert_remaining_seconds` | HTTPS readiness and certificate lifetime |
| `up`, `node_cpu_seconds_total`, `node_memory_MemAvailable_bytes`, `node_memory_MemTotal_bytes` | Per-host scrape health, CPU and memory |
| `node_filesystem_avail_bytes`, `node_filesystem_size_bytes` | Per-host disk capacity on monitored mountpoints |
| `postgresql_backends`, `postgresql_connection_max`, `postgresql_db_size_bytes` | PostgreSQL server connection and size measurements |
| `redis_memory_used_bytes`, `redis_maxmemory_bytes`, `redis_keys_evicted_total`, `redis_connections_rejected_total` | Application and queue Redis server metrics |
| `node_textfile_mtime_seconds`, `orderflow_pgbackrest_metrics_collection_success`, `orderflow_pgbackrest_repository_healthy`, `orderflow_pgbackrest_backup_age_seconds` | Report freshness, physical backup status and age |
| `orderflow_logical_backup_last_success_timestamp_seconds`, `orderflow_logical_restore_last_success_timestamp_seconds` | Successful logical backup and restore timestamps |
| `orderflow_postgres_wal_archive_pending_segments`, `orderflow_postgres_wal_archive_oldest_pending_seconds`, `orderflow_postgres_wal_archive_failed_total` | WAL archive backlog and failures |
