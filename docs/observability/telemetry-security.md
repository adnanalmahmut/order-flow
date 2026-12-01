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

## Enforcement model

Privacy is enforced structurally, not by detecting secrets with patterns:

1. **Key allowlists.** Spans, metric views and the log bridge export only
   listed keys.
2. **Value shapes.** Each allowed key declares a shape — bounded token,
   opaque identifier, route template, host, SQL summary, number or boolean.
   A string that does not fit is dropped (classification keys such as
   `error.type` collapse to `_OTHER`). Free text therefore cannot leave the
   process even under an allowlisted key.
3. **No free-text fields.** Exception messages, stack traces, span status
   messages, BullMQ failure reasons, provider responses and SQL text/parameters
   are never exported. Errors are exported as a code-defined classification.
4. **Routes, not paths.** HTTP spans, metrics and logs carry the matched route
   template; requests that never match a route (404, or rejected before
   routing) carry `http.route="(unrouted)"`. Raw and encoded paths, query
   strings, headers, client addresses and user agents are not exported.
5. **Defence in depth.** Regex redaction (credentials in URLs, bearer tokens,
   Stripe keys and signatures, emails, card-like numbers) still runs on the few
   exported log bodies and on stderr diagnostics, but nothing relies on it.

| Signal | Control | Location |
| --- | --- | --- |
| Spans | `SanitizingSpanExporter`: key/value policy, SQL → `db.query.summary`, status message dropped, exception events reduced to `exception.type`, span names must be route-template shaped. | `telemetry.sanitizer.ts` |
| Logs | Pino bridge exports an explicit field list (event, codes, correlation IDs, measurements) with shape checks, `http.request.method`/`http.route`/`http.response.status_code` from the request context, and `error.type` from `err.code`/`err.type`. Bodies are exported only for code-defined messages (structured `event` logs, framework startup lines, pino-http request lines). Stdout output is unchanged. | `telemetry.log-bridge.ts` |
| Metrics | Library views keep allowlisted keys and validate their values (`boundedAttributes`). Application metrics use bounded registry values. | `telemetry.views.ts`, `telemetry.metrics.ts` |
| Span limits | Attribute value length 256, 64 attributes, 32 events, 16 links per span. | `telemetry.constants.ts` |
| Propagation | Only W3C `traceparent`/`tracestate`; no baggage. Signed third-party callbacks start new traces; remote parents cannot force sampling. | `telemetry.propagation.ts`, `telemetry.bootstrap.ts` |
| Exporter headers | Explicit empty headers; no ambient credentials attached. | `telemetry.bootstrap.ts` |
| Diagnostics | SDK/exporter errors on stderr, redacted and rate-limited. | `telemetry.diagnostics.ts` |

Request IDs (`x-request-id`, restricted to `[A-Za-z0-9._:-]{1,128}`) and
internal UUIDs are exported for correlation. User IDs are not exported in logs.

Tests use opaque markers that match no secret pattern, so only the structural
policy can stop them: `telemetry.sanitizer.spec.ts`, `telemetry.context.spec.ts`,
`telemetry-privacy.integration.spec.ts` (provider and database errors) and
`telemetry-runtime.integration.spec.ts` (compiled API: encoded paths, a real
PostgreSQL error, unrouted requests; asserts on the exported OTLP payloads).

## Adding a new attribute

1. Prefer an existing semantic-convention key.
2. Application keys use the `orderflow.` prefix and bounded values.
3. Never put identifiers into metric attributes.
4. Extend `telemetry.sanitizer.spec.ts` when the allowlist changes.
