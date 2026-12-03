# Production observability

The base Compose file keeps the Collector on the private network and discards
received telemetry. External export requires the explicit
[observability Compose fragment](../../infra/production/compose.observability.yaml).
The fragment adds a dedicated egress network and uses TLS-verified OTLP/HTTP
to send data to the configured Grafana Cloud stack. Avoid sending staging and
production to the same metrics datasource because the shared Grafana alerts
aggregate by service.

## Configure export

In the Compose settings file, set `ORDERFLOW_GRAFANA_OTLP_HOST` to the hostname
from the Grafana Cloud OTLP gateway URL, without a scheme or path. The Collector
uses that hostname with HTTPS and the `/otlp` base path. Create a scoped Grafana
Cloud access-policy token with metrics, logs and traces write permissions.
[Grafana Cloud Collector setup](https://grafana.com/docs/opentelemetry/collector/opentelemetry-collector/)

Place the Grafana OTLP instance ID, token and monitoring database password in
protected single-value files. The default files under `/etc/orderflow/secrets`
are `grafana_instance_id`, `grafana_otlp_token` and `postgres_monitor_password`.
Use host UID 10001 and mode 0400 for these Collector-only files. The Collector
also reads the existing Redis files through supplemental GID 1000. Keep the
enclosing directory root-owned and mode 0700. To rotate a mounted credential,
replace its host file and recreate the Collector. See [secrets](secrets.md).

Set `OTEL_SDK_DISABLED=false` and
`OTEL_EXPORTER_OTLP_ENDPOINT=http://collector:4318` in the application runtime
settings for each replica. Leave `OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf` and
`OTEL_TRACES_SAMPLER_ARG=0.1` at their defaults unless adjusting sample volume.
Use `OTEL_LOGS_EXPORTER=none` if application OTLP log export must be disabled.
Keep the Collector OTLP receiver and its health port private. Recreate the APIs
and workers after changing their runtime settings.

Append `-f infra/production/compose.observability.yaml` after
`-f infra/production/compose.yaml` for the enabled deployment. Validate the
merged configuration with `docker compose config --quiet` using the same
files and Compose settings. Keep using that file list for later Compose
operations on the stack.

## Private metrics sources

- **PostgreSQL.** The receiver connects as `orderflow_monitor`, scoped to
  `ORDERFLOW_MONITOR_POSTGRES_DATABASE` (default `orderflow`). The endpoint
  defaults to `10.77.0.1:5432` over WireGuard. For a single-host database,
  set `ORDERFLOW_MONITOR_POSTGRES_ENDPOINT=postgres:5432` and use the internal
  network. Query samples and query plans stay disabled. See
  [database role setup](database.md).
- **Redis.** The Collector reads `INFO` from both private instances. The
  resulting jobs are `orderflow-redis-application` and
  `orderflow-redis-queue`.
- **HTTPS.** The Collector checks the public API readiness URL and observes
  the TLS certificate lifetime every 30 seconds. A separate external
  uptime check can detect failure when the entire application host has lost
  connectivity. The Grafana readiness and telemetry alerts treat missing
  exports as unavailable.
- **Hosts and backups.** The Collector scrapes node_exporter over the private
  network. The two targets default to `10.77.0.2:9100` and `10.77.0.1:9100`.
  Override `ORDERFLOW_MONITOR_APP_NODE_EXPORTER` or
  `ORDERFLOW_MONITOR_DATABASE_NODE_EXPORTER` when the private addresses
  differ. The scrape keeps CPU, memory, selected filesystem metrics and
  the approved backup and WAL series.

Install the distribution's `prometheus-node-exporter` package on both hosts.
Set its service arguments to the following flags, using the WireGuard IP
for that host. Start the unit after WireGuard has configured the interface.
Create the textfile directory so the exporter's service account can traverse
it and read the backup reports. Backup operators or timers need write access
for atomic replacement of the reports.

```text
--web.listen-address=10.77.0.2:9100
--collector.disable-defaults
--collector.cpu
--collector.meminfo
--collector.filesystem
--collector.textfile
--collector.textfile.directory=/var/lib/node_exporter/textfile_collector
```

On the database host, permit TCP 9100 on WireGuard only from
`10.77.0.2`. On the application host, permit the same port only from the
local Collector bridge (`ORDERFLOW_MONITOR_EGRESS_SUBNET`, default
`172.30.63.0/29`). Keep the exporter ports off the public interface. Check that
both availability series for `job="orderflow-hosts"` are present and equal to 1
before relying on the alerts.
[Node exporter collectors](https://github.com/prometheus/node_exporter#collectors)

### Single host

When the database runs in the application project, both host targets are the
same machine. Let node_exporter listen on `0.0.0.0:9100`, allow TCP 9100 in
UFW only from the Collector bridge (`ORDERFLOW_MONITOR_EGRESS_SUBNET`, default
`172.30.63.0/29`) and keep 9100 out of the provider firewall. In
`/etc/orderflow/compose.env` set:

```ini
ORDERFLOW_MONITOR_POSTGRES_ENDPOINT=postgres:5432
ORDERFLOW_MONITOR_APP_NODE_EXPORTER=172.30.63.1:9100
ORDERFLOW_MONITOR_DATABASE_NODE_EXPORTER=172.30.63.1:9100
ORDERFLOW_POSTGRES_MONITOR_PASSWORD_FILE=/etc/orderflow/secrets/collector/postgres_monitor_password
ORDERFLOW_GRAFANA_INSTANCE_ID_FILE=/etc/orderflow/secrets/collector/grafana_instance_id
ORDERFLOW_GRAFANA_OTLP_TOKEN_FILE=/etc/orderflow/secrets/collector/grafana_otlp_token
```

The role bootstrap requires `postgres_monitor_password` to stay private
(`0600`), while the Collector reads its secrets through group `1000`. Give
the Collector its own copy: root-owned, group `1000`, mode `0440`, in a
`0750 root:1000` directory, together with `grafana_instance_id` and
`grafana_otlp_token`. Add `compose.observability.yaml` to
`ORDERFLOW_COMPOSE_EXTRA_FILES` so deployments keep the export.

### Collector memory

`docker stats` includes the file-backed page cache of the large
`otelcol-contrib` binary, which the kernel reclaims under pressure. Measured
with the production configuration and a 192 MiB limit: about 58 MiB of
anonymous memory idle, the same with the Grafana Cloud pipelines active and
their exports failing, and a cgroup peak of 134.5 MiB without OOM. The
`memory_limiter` (128 MiB plus a 32 MiB spike allowance) bounds the heap well
below the container limit, so the limits are unchanged. Judge pressure from
the cgroup's `anon` memory, not the `docker stats` percentage.

Use `/var/lib/node_exporter/textfile_collector` for the logical backup and
restore reports and the pgBackRest/WAL report. Logical jobs use
`ORDERFLOW_BACKUP_METRICS_DIR`. Filesystem series cover `/` and dedicated
mounts at `/var/lib/postgresql`, `/var/lib/pgbackrest` or `/var/lib/orderflow`.
When using a different data mount, add its path to the Collector's filesystem
allowlist. See [logical recovery](recovery.md) and
[physical backups](physical-backup.md).

## Dashboards and alerts

Use the seven existing [OrderFlow dashboards](../../infra/observability/grafana/dashboards).
Map the dashboards and rules to the Grafana Cloud Prometheus datasource UID in
place of the local `prometheus` UID. Import the original
[application definitions](../../infra/observability/grafana/alerting/orderflow-alert-rules.json)
and the separate
[production infrastructure definitions](../../infra/observability/grafana/alerting/orderflow-production-alert-rules.json)
through the dashboard and alert provisioning tools used by the stack. Configure
and verify a real on-call contact point in the intended environment. The
repository contact policy is a local placeholder.

System Overview shows HTTPS readiness, TLS expiry, CPU, memory and disk. Database
& Redis shows server connections, memory, recovery age and WAL backlog. The
existing worker and commerce views report heartbeat and queue age, exhausted
payment processing, reconciliation and database guard invariants. Reconcile
financial amounts against PostgreSQL. Route selected alerts to the
[application runbooks](../observability/runbooks/).

For backup or WAL alerts, check report timestamps and the producer's
collection-success signal before using reported ages. Inspect the matching
backup system and archive backlog over the database's private access path.
The default freshness thresholds are 26 hours for backups, eight days for
a verified logical restore and five minutes for an aging WAL backlog. Adjust
them with the configured schedules and recovery targets.

## Telemetry privacy and local verification

The Collector accepts the service identities used by OrderFlow, bounds ingress
and memory, and uses small batches with a finite exporter queue and retry
window. It strips unsupported attributes and values, status text, trace state
and event details before external export. Log bodies are fixed application or
HTTP completion messages, with severity, trace/span correlation and numeric HTTP
status retained. Metrics keep known route templates and bounded dimensions.
Application stdout stays on the deployment host.

Run the isolated export check on Linux with Docker and OpenSSL:

```bash
node infra/production/collector/smoke.mjs
```

The check starts the pinned Collector and a loopback TLS receiver. It verifies
synthetic file-backed authentication, actual trace/metric/log payloads, host and
backup series, and healthy and failing HTTPS readiness. It checks for synthetic
markers in payloads, including retained metric dimensions. Live Grafana Cloud
ingestion and notification delivery require environment verification after
deployment.
