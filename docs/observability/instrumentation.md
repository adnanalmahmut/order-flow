# Instrumentation

## Bootstrap order

Rspack bundles `src/` into ESM entrypoints whose external `import`
statements are hoisted. Instrumentation must patch `pg`, `pg-pool`, `ioredis`,
`redis` and `http` before the application graph imports them, so each
entrypoint is a thin loader:

```text
dist/main.js           startTelemetry({ role: 'api' })    -> import('./chunks/api-runtime.js')
dist/worker.main.js    startTelemetry({ role: 'worker' }) -> import('./chunks/worker-runtime.js')
dist/messaging.cli.js  startTelemetry({ role: 'cli' })    -> import('./chunks/messaging-cli-runtime.js')
```

Enabled instrumentations: HTTP, undici, `pg`, `ioredis` (BullMQ) and
`redis` (application Redis); see `tracing-guide.md` for span semantics.
`startTelemetry` enables the instrumentations and then `require`s the
instrumented CommonJS packages once. ESM imports of those packages resolve to
the same CommonJS module instances, so the bundled application receives the
patched prototypes without an experimental ESM loader hook.
`syncBuiltinESMExports()` propagates patched `http`/`https` exports to ESM
namespaces. The compiled behavior is verified by
`test/integration/telemetry-runtime.integration.spec.ts`.

The entry chunk only contains configuration parsing and OpenTelemetry
packages; the application chunks are named `chunks/*-runtime.js`.

## Registration rules

- One SDK per process: the runtime is stored under
  `Symbol.for('orderflow.telemetry.runtime')`; repeated calls return it.
- `OTEL_SDK_DISABLED=true` (the default) registers no global providers.
  `@opentelemetry/api` then returns no-op tracers and meters, and logs keep
  their pre-telemetry shape (no `trace_id` fields, `service` = `APP_NAME`).
- One-shot CLI commands stay disabled unless
  `ORDERFLOW_TELEMETRY_CLI_ENABLED=true`.
- `src/openapi/export-openapi.ts` never starts telemetry; generated OpenAPI is
  unaffected.

## Resource attributes

| Attribute | Value |
| --- | --- |
| `service.name` | `orderflow-api`, `orderflow-worker` (`orderflow-cli` when enabled) |
| `service.namespace` | `orderflow` |
| `service.version` | `ORDERFLOW_RELEASE_VERSION`, else the version baked into the build (`ORDERFLOW_BUILD_VERSION` at build time, else `apps/api/package.json`) |
| `deployment.environment.name` | `NODE_ENV` |
| `service.instance.id` | `OTEL_SERVICE_INSTANCE_ID`, else a random UUID per process |

## Logs

Pino stays the only logger. A `mixin` adds `trace_id`, `span_id` and
`trace_flags` from the active async context on every log call. With
`OTEL_LOGS_EXPORTER=otlp` (default when telemetry is enabled), Pino's
`hooks.streamWrite` mirrors each serialized, redacted line to the OTLP log
pipeline; stdout output is unchanged and keeps working when the Collector is
down. Set `OTEL_LOGS_EXPORTER=none` where a platform agent already ships
stdout, so each record is ingested exactly once.

## Lifecycle

- Batch processors with bounded queues (`OTEL_BSP_*`) and exporter timeouts
  (`OTEL_EXPORTER_OTLP_TIMEOUT`).
- `TelemetryModule` is global; Nest runs global modules' shutdown hooks last,
  so telemetry is flushed after HTTP, queues, schedulers and pools drain.
- The flush is bounded by `OTEL_EXPORTER_OTLP_TIMEOUT` and stays inside the
  worker's `WORKER_SHUTDOWN_TIMEOUT_MS` budget. No extra signal handlers are
  installed.
- Startup and readiness never wait for the Collector. Export failures are
  reported as rate-limited `telemetry_diagnostic` lines on stderr.

## Verification

Required CI (deterministic, no external backend):

| Scenario | Test |
| --- | --- |
| Successful checkout (orchestration span, DB work, committed metric) | `telemetry-verification.integration.spec.ts` |
| Insufficient inventory (classified business rejection) | `telemetry-verification` |
| Serializable retry (retry metric, no duplicate effects) | `telemetry-verification` |
| Delayed expiration (separate short spans, causal context) | `telemetry-verification` |
| Redis outage (dispatch failure telemetry, durable pending work) | `telemetry-verification` |
| Worker restart (recovery with preserved durable context) | `telemetry-verification` |
| Payment provider timeout (gateway failure, reconciliation) | `telemetry-verification` |
| Late payment capture (compensation and refund trace) | `telemetry-verification` |
| Duplicate provider event (no duplicate transition count) | `telemetry-verification` |
| Dead-letter replay | `telemetry-verification` |
| Two API and two worker instances | `telemetry-runtime.integration.spec.ts` |
| Collector outage | `telemetry-runtime` |
| Sensitive payload | `telemetry-runtime`, `telemetry.sanitizer.spec.ts` |
| Compiled HTTP/pg spans and log correlation | `telemetry-runtime` |
| Backlog semantics, idempotent replay, rollback | `telemetry-metrics.integration.spec.ts`, `transaction-retry.spec.ts` |
| Legacy outbox rows, malformed job metadata, migration | `durable-trace-context`, `outbox-trace-context-migration` |
| Dashboards/alerts reference catalogued metrics, never `sum` global gauges | `observability-provisioning.spec.ts` |
| SLI values and alert states for healthy, erroring, low-traffic and missing telemetry; stale, never-successful and absent backlog sources (real Prometheus engine) | `alert-rules-promql.integration.spec.ts` |
| Privacy with opaque markers: provider errors, database errors, encoded paths, unrouted requests | `telemetry-privacy.integration.spec.ts`, `telemetry-runtime` |
| Exhausted provider-event claims escalate to review once | `exhausted-provider-event.integration.spec.ts` |

Real stack (not in required CI): `pnpm observability:smoke` — see
[local-setup.md](./local-setup.md#smoke-test). Signed Stripe webhooks are
exercised by the existing Stripe e2e tests; duplicate-event telemetry is
verified on the provider-event path they share.
