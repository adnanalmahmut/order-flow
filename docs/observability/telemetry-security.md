# Telemetry Security and Privacy Policy

Telemetry is treated as data that leaves the trust boundary. Every signal is
filtered in-process before export; Collector-side redaction is an additional
layer, never the only one.

## Never exported

- Authentication tokens, session identifiers and cookies.
- Passwords and password-reset or verification links.
- Stripe secret keys, webhook secrets, `Stripe-Signature` values and PaymentIntent client secrets.
- Payment card data.
- Raw webhook bodies, request bodies and response bodies.
- Database and Redis connection strings or credentials.
- SQL parameter values and full SQL statements.
- Redis command arguments.
- Customer email addresses and other PII that is not required for diagnosis.

## Enforcement points

| Signal | Control | Location |
| --- | --- | --- |
| Spans | `SanitizingSpanExporter` wraps the OTLP exporter. Only allowlisted attribute keys survive; `db.statement`/`db.query.text` become `db.query.summary` (`SELECT payments`); string values are length-bounded and scrubbed for URLs with credentials, bearer tokens, Stripe keys/secrets/signatures, emails, card-like numbers and token query parameters. Exception stack traces are dropped; messages are scrubbed. | `apps/api/src/infrastructure/observability/telemetry.sanitizer.ts` |
| Span limits | Attribute value length 256, 64 attributes, 32 events, 16 links per span. | `telemetry.constants.ts` |
| Logs | The OTLP log bridge receives the line **after** Pino serialization, so all existing `redact` rules apply first. It then drops sensitive keys, flattens only `req.method`, `req.url` (path, query stripped), `res.statusCode` and `err.type/message/code`, and scrubs string values. | `telemetry.log-bridge.ts`, `infrastructure/logging/logger-options.factory.ts` |
| Metrics | Instrument attributes come from a bounded registry. Library metrics are pinned to attribute allowlists through SDK views, so upgrades cannot add raw URLs or IDs as labels. | `telemetry.views.ts` |
| HTTP | No request/response headers are captured. Query strings never reach attributes; spans and metrics use the normalized route template only. Health probes are not traced. | `telemetry.instrumentations.ts` |
| Propagation | Only W3C `traceparent`/`tracestate` are propagated. Baggage is not propagated. Inbound trace context is never used for authentication or business identity. | `telemetry.bootstrap.ts` |
| Exporter headers | Exporters are constructed with explicit empty headers so undeclared ambient credentials are never attached. | `telemetry.bootstrap.ts` |
| Diagnostics | SDK/exporter errors are written to stderr, scrubbed and rate-limited (one line per category per minute with a suppressed count). | `telemetry.diagnostics.ts` |

## Allowed attribute families

Stable HTTP semantics (`http.request.method`, `http.route`,
`http.response.status_code`, `url.scheme`, `server.address`, `server.port`),
database summaries (`db.system.name`, `db.namespace`, `db.operation.name`,
`db.collection.name`, `db.query.summary`), messaging (`messaging.*`,
selected `bullmq.*` keys), error classification (`error.type`,
`exception.type`, scrubbed `exception.message`) and application-owned
`orderflow.*` keys. `orderflow.*` keys whose suffix resembles a credential or
payload carrier (`token`, `secret`, `email`, `body`, `payload`, ...) are
rejected even when emitted by application code.

Entity identifiers (UUIDs) may appear as span attributes for correlation but
never in span names or metric labels.

## Adding a new attribute

1. Prefer an existing semantic-convention key.
2. Application keys use the `orderflow.` prefix and bounded values.
3. Never put identifiers into metric attributes.
4. Extend `telemetry.sanitizer.spec.ts` when the allowlist changes.
