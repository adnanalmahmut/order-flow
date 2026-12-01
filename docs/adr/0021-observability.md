# ADR 0021: OpenTelemetry Observability

- **Status:** Accepted
- **Date:** 2026-12-01

## Context

The API and worker run as separate processes coordinating through PostgreSQL,
the transactional outbox, BullMQ/Redis and a payment provider boundary
(ADRs 0017–0020). Operators had logs and `worker:status`, but no traces across
asynchronous hops, no metrics for latency, saturation or durable backlog, and
no alerting. Telemetry must never compromise commerce processing or leak
sensitive data, and the bundled ESM build (Rspack, multi-entry) constrains how
instrumentation can be loaded.

## Decision

1. **OpenTelemetry only.** Traces, metrics and logs use the OpenTelemetry SDK
   (pinned 3.1.x / 0.301.x) and OTLP HTTP (`http/protobuf`). No `prom-client`.
   Disabled by default (`OTEL_SDK_DISABLED=true`); one-shot CLI telemetry needs
   `ORDERFLOW_TELEMETRY_CLI_ENABLED=true`.
2. **Bootstrap before the application graph.** Entrypoints call
   `startTelemetry()` and then dynamically import the application chunk.
   Instrumented CommonJS packages are `require`d right after instrumentations
   are enabled, so ESM imports share the patched instances; no experimental
   loader hooks. One SDK per process; no-op when disabled.
3. **One log path.** Pino remains the only logger. A `mixin` adds the active
   `trace_id`/`span_id`; `hooks.streamWrite` mirrors the already-redacted line
   to OTLP logs (`OTEL_LOGS_EXPORTER=none` when a platform ships stdout).
4. **In-process privacy enforcement.** An attribute allowlist, SQL
   summarization and text scrubbing run in the span exporter and log bridge;
   metric views pin library labels. Only W3C trace context is propagated;
   signed third-party callbacks always start new traces and remote parents
   cannot force sampling.
5. **Durable context.** `outbox_events` gains nullable, format-checked
   `traceparent`/`tracestate` written in the publishing transaction (additive
   migration, no backfill). BullMQ's native `telemetry` option carries context
   in job options, leaving payloads and job IDs unchanged. Noisy BullMQ
   internals (blocking polls, lock renewal) are not traced.
6. **Metrics semantics.** Business counters are recorded after commit
   (`afterCommit`), never for replays or rolled-back attempts. Durable backlog
   comes from read-only PostgreSQL observations with database time; failed
   observations emit no data (delta temporality for gauges). Global
   observations are aggregated with `max`, never `sum`. Financial uniqueness is
   a hard invariant enforced by PostgreSQL; telemetry verifies the guards.
7. **Lifecycle.** Batch processors with bounded queues and deadlines; a global
   `TelemetryModule` flushes after all other modules within the existing
   shutdown budget; no new signal handlers; startup never waits for the
   Collector.
8. **Local operations.** `grafana/otel-lgtm` (pinned, loopback-bound, dev/test
   only) with version-controlled, auto-provisioned dashboards, alert rules and
   trace↔log navigation; runbooks reuse existing CLI and admin endpoints.

## Consequences

- An API request can be followed through PostgreSQL, the outbox, BullMQ and
  worker processing, including after restarts and Redis recovery.
- Telemetry adds a nullable column pair to `outbox_events` and a small per-call
  overhead; disabled deployments behave exactly as before.
- `outbox_events` remain immutable; trace metadata never influences routing,
  idempotency or deduplication.
- Required CI stays deterministic (in-memory exporters and an OTLP test
  receiver); the real-stack smoke test (`pnpm observability:smoke`) is separate.
- Production deployments need their own Collector and backends; the LGTM image
  is not production infrastructure.
