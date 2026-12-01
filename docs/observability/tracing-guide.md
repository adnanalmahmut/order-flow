# Tracing Guide

## What is traced

| Layer | Source | Notes |
| --- | --- | --- |
| Inbound HTTP | `@opentelemetry/instrumentation-http` | Span name `METHOD /route/template`; `http.route` set from the matched Nest route via `setOnRouteTriggered`. Unmatched paths keep the bare method name. Health probes are not traced. |
| Outbound HTTP | `instrumentation-http`, `instrumentation-undici` | Only inside an existing trace. |
| PostgreSQL | `instrumentation-pg` | `requireParentSpan`; SQL text is reduced to `db.query.summary` (`SELECT payments`) at export. `pg-pool.connect` spans show connection acquisition. |
| Transactions | `runTransactionWithRetry` | `db.transaction` span (scope, isolation, retries) with a `db.transaction.retry` event per serialization failure (`40001`) or deadlock (`40P01`). Only created inside an existing trace. |
| App Redis (`redis`) | `instrumentation-redis` | Command name only; `orderflow.redis.role=application` (sessions, auth, rate limiting). |
| Queue Redis (`ioredis`) | `instrumentation-ioredis` | Command name only; `orderflow.redis.role=queue`. Blocking polls run outside spans and are not traced. |
| BullMQ | `QueueTelemetry` adapter (`infrastructure/queue/queue-telemetry.ts`) using BullMQ's native `telemetry` option | `add <queue>.<job>`, `process <queue>`, `complete`, `fail`, `retry`, `delay`. `getNextJob`, lock renewal and stall scans are suppressed. Stalls emit a short `queue.job.stalled` span. Coalesced scheduling adds a `queue.job.coalesced` event. |

## Domain spans

Stable names, never containing identifiers (identifiers are attributes):

| Module | Spans |
| --- | --- |
| Checkout | `checkout.create`, `checkout.cancel`, `checkout.confirm`, `checkout.expire` |
| Inventory | `inventory.reserve`, `inventory.release`, `inventory.consume` |
| Payments | `payment.create`, `payment.apply`, `payment.reconcile`, `payment.webhook.process`, `payment.event.process`, `payment.operation.execute` |
| Gateway | `payment.gateway.execute` (every provider call; `orderflow.gateway.outcome` = `success` / `timeout` / `failure`; circuit rejections add `payment.gateway.circuit_rejected`) |
| Refunds | `refund.request`, `refund.execute`, `refund.reconcile` |
| Messaging | `outbox.relay`, `outbox.dispatch`, `outbox.replay`, `inbox.process` |
| Worker | `worker.repair` (outbox and checkout repair), `worker.schedule` (payment scheduler) |

Use `@Traced(SPAN.x, (...args) => attributes)` or `withSpan(SPAN.x, fn)` from
`infrastructure/observability/telemetry.tracing.ts`. Add a span only at an
orchestration boundary, not per repository method.

`checkout.create` carries `orderflow.checkout.outcome` = `created` or
`replayed` (idempotent replay). HTTP server spans carry
`orderflow.http.failure_class` = `business` (registered problem code),
`client` or `system`, plus `orderflow.http.problem_code`.

## Durable propagation

```text
API request span
  └─ db.transaction ── publishInTx stores traceparent/tracestate on outbox_events (same transaction)
        ⋮ (PostgreSQL; survives restarts and Redis loss)
outbox.relay (worker pass, root) ──link──┐
outbox.dispatch (parent = stored context) ┘
  └─ add <queue>.<event>   (context written to BullMQ job opts.telemetry.metadata)
        ⋮ (delay: no span stays open)
     process <queue>        (new span per attempt, parent = add)
       └─ inbox.process
            └─ checkout.expire / payment.* ...
```

- `outbox_events.traceparent` / `tracestate` are nullable, format-checked
  columns added by migration `20261201215259_outbox_trace_context`. They are
  separate from `payload`, `correlation_id` and `causation_id`, which keep
  their meaning. Existing rows are not backfilled.
- Missing or invalid stored context starts a new trace and sets
  `orderflow.messaging.trace_context` = `absent` / `invalid`; processing is
  unaffected.
- Job payloads (`schemaVersion: 1`) and deterministic job IDs are unchanged;
  context travels only in BullMQ job options. Malformed or oversized metadata
  is ignored.
- Repairs and redeliveries re-dispatch from PostgreSQL with the stored context,
  so the trace continues after a worker restart or Redis recovery.
- Payment work (`payment-processing`) is scheduled from PostgreSQL by the
  payment scheduler; each `worker.schedule` pass is the parent of the jobs it
  enqueues. Correlate with the API operation through `orderflow.payment.id` /
  `orderflow.checkout.id`.

## Webhooks and untrusted context

- Requests carrying `Stripe-Signature` always start a new trace: the
  propagator refuses inbound `traceparent` on signed callbacks.
- `payment.webhook.process` records `orderflow.webhook.verification`,
  `orderflow.webhook.event_type` and `orderflow.webhook.outcome`
  (`recorded` / `duplicate`). Signature failures appear as a sanitized
  `error.type`. Raw bodies and signatures are never attributes.
- After verification the span is correlated with `orderflow.payment.id` from
  the verified event. No span link is created because the original operation's
  span context is not stored.
- Remote parents never force sampling: parent-based samplers re-apply the
  trace-id ratio to remote parents.

## Finding a trace

1. From a log line: copy `trace_id` (stdout and Loki) into Tempo.
2. From an outbox delivery: `SELECT traceparent FROM outbox_events WHERE id = ...`
   – the second field is the trace ID.
3. From an entity: search Tempo by attribute, e.g.
   `{ span.orderflow.checkout.id = "<uuid>" }`.
