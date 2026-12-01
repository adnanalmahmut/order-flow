# Local Observability Setup

The observability stack is optional; `pnpm infra:dev:up` and the application
work without it.

## Start

```bash
pnpm infra:dev:up
pnpm db:migrate
pnpm observability:up
```

`pnpm observability:up` starts `grafana/otel-lgtm:0.41.0`
(`infra/compose/compose.observability.yaml`) with all ports bound to
`127.0.0.1`:

| Service | URL |
| --- | --- |
| Grafana (anonymous admin, loopback only) | http://localhost:3000 |
| OTLP gRPC | localhost:4317 |
| OTLP HTTP | http://localhost:4318 |
| Prometheus / Tempo / Loki APIs (smoke test) | :9090 / :3200 / :3100 |

The API keeps port 4000. Grafana's 3000 is also the default frontend origin in
`TRUSTED_ORIGINS`; no frontend runs in this phase.

## Enable telemetry

In `apps/api/.env` (100 % sampling for local work):

```bash
OTEL_SDK_DISABLED=false
OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318
OTEL_TRACES_SAMPLER=parentbased_always_on
OTEL_METRIC_EXPORT_INTERVAL=15000
```

Then run `pnpm dev`, or `pnpm build` followed by `pnpm --filter @app/api start:prod` and `pnpm start:worker`.
Dashboards appear in the **OrderFlow** folder; alert rules under
*Alerting → Alert rules*.

## Commands

| Command | Purpose |
| --- | --- |
| `pnpm observability:up` / `:down` | Start / stop the stack (data kept in the `lgtm-data` volume) |
| `pnpm observability:logs` | Follow stack logs |
| `pnpm observability:config` | Validate the Compose file |
| `pnpm observability:generate` | Regenerate dashboards and alert rules after editing `generate.mjs` |
| `pnpm observability:smoke` | Real-stack smoke test (below) |

## Smoke test

Requires a migrated database, Redis, the stack and `pnpm build`:

```bash
pnpm observability:smoke
```

It starts the compiled API and worker with telemetry on, generates traffic and
verifies — by querying the backends, not exporter responses — that metrics are
in Prometheus, traces in Tempo (TraceQL by instance and route span), logs in
Loki with `trace_id` that resolves in Tempo, that six dashboards and fourteen
alert rules are provisioned and evaluate without errors, and that every metric
referenced by dashboards and alerts exists. Override connection settings with
`DATABASE_URL`, `REDIS_URL` and `SMOKE_*` variables.

The smoke test is not part of required CI; deterministic telemetry tests
(in-memory exporters and an OTLP test receiver) run in `pnpm test` and
`pnpm test:integration`.

## Navigating signals

- Log → trace: in Loki, expand a line and use the `trace_id` link.
- Trace → logs: in Tempo, *Logs for this span* opens Loki filtered by
  `service_name` and `trace_id`.
- Metric → trace: exemplar links are configured on the Prometheus datasource.

## Resource usage

The LGTM container is limited to 2 GiB. With telemetry enabled the SDK keeps at
most `OTEL_BSP_MAX_QUEUE_SIZE` (2 048) spans and log records per process; when
the Collector is down, batches are dropped after `OTEL_EXPORTER_OTLP_TIMEOUT`.
