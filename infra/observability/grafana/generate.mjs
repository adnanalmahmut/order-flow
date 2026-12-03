// Generates the provisioned Grafana dashboards and alert rules.
// Run: node infra/observability/grafana/generate.mjs
// Metric names are the Prometheus translations verified against
// grafana/otel-lgtm (see docs/observability/metrics-catalog.md).
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));
const API = 'job="orderflow/orderflow-api"';
const WORKER = 'job="orderflow/orderflow-worker"';
const PROM = { type: 'prometheus', uid: 'prometheus' };
const RUNBOOKS =
  'https://github.com/adnanalmahmut/order-flow/blob/main/docs/observability/runbooks';

let panelId = 0;
function panel(title, exprs, opts = {}) {
  panelId += 1;
  const targets = (Array.isArray(exprs) ? exprs : [exprs]).map((e, i) => ({
    datasource: PROM,
    refId: String.fromCharCode(65 + i),
    expr: typeof e === 'string' ? e : e.expr,
    legendFormat: typeof e === 'string' ? '' : (e.legend ?? ''),
  }));
  return {
    id: panelId,
    type: opts.type ?? 'timeseries',
    title,
    description: opts.description ?? '',
    datasource: PROM,
    gridPos: {
      x: opts.x ?? 0,
      y: opts.y ?? 0,
      w: opts.w ?? 12,
      h: opts.h ?? 8,
    },
    targets,
    fieldConfig: {
      defaults: {
        unit: opts.unit ?? 'short',
        ...(opts.thresholds
          ? {
              thresholds: {
                mode: 'absolute',
                steps: opts.thresholds.map(([value, color]) => ({
                  value,
                  color,
                })),
              },
              color: { mode: 'thresholds' },
            }
          : {}),
        ...(opts.min !== undefined ? { min: opts.min } : {}),
        ...(opts.max !== undefined ? { max: opts.max } : {}),
      },
      overrides: [],
    },
    options:
      (opts.type ?? 'timeseries') === 'timeseries'
        ? {
            legend: {
              displayMode: 'table',
              placement: 'bottom',
              calcs: ['lastNotNull', 'max'],
            },
            tooltip: { mode: 'multi' },
          }
        : opts.type === 'stat'
          ? {
              reduceOptions: {
                calcs: ['lastNotNull'],
                fields: '',
                values: false,
              },
              colorMode: 'background',
              graphMode: 'none',
            }
          : {},
  };
}

function layout(panels, columns = 2) {
  const width = 24 / columns;
  return panels.map((p, i) => {
    const w = p.gridPos.w === 12 ? width : p.gridPos.w;
    return {
      ...p,
      gridPos: {
        ...p.gridPos,
        w,
        x: (i % columns) * width,
        y: Math.floor(i / columns) * p.gridPos.h,
      },
    };
  });
}

function dashboard(uid, title, description, panels, extra = {}) {
  return {
    uid,
    title,
    description,
    tags: ['orderflow', 'observability'],
    timezone: 'browser',
    schemaVersion: 39,
    version: 1,
    editable: true,
    refresh: '30s',
    time: { from: 'now-1h', to: 'now' },
    templating: { list: [] },
    annotations: { list: [] },
    links: [
      {
        title: 'OrderFlow dashboards',
        type: 'dashboards',
        tags: ['orderflow'],
        asDropdown: true,
        includeVars: false,
        keepTime: true,
      },
    ],
    panels,
    ...extra,
  };
}

const q = (expr, legend) => ({ expr, legend });
const p95 = (metric, selector, by = '') =>
  `histogram_quantile(0.95, sum by (le${by ? `, ${by}` : ''}) (rate(${metric}_bucket{${selector}}[$__rate_interval])))`;
// SLI building blocks. The 5xx numerator falls back to 0 only when request
// series exist, which separates four cases: healthy traffic without any 5xx
// series (ratio 0), traffic with server errors (ratio > 0), insufficient
// traffic (guard fails: no result) and missing telemetry (no result). Missing
// data is never turned into "100 % available".
export const MIN_ALERT_REQUEST_RATE = 0.1; // req/s over the alert window
export const MIN_SLO_REQUESTS = 1000; // requests in the SLO window
const REQUESTS = `http_server_request_duration_seconds_count{${API}}`;
const SERVER_ERRORS = `http_server_request_duration_seconds_count{${API},http_response_status_code=~"5.."}`;
const requestTotal = (fn, window) => `sum(${fn}(${REQUESTS}[${window}]))`;
const errorTotal = (fn, window) =>
  `(sum(${fn}(${SERVER_ERRORS}[${window}])) or (${requestTotal(fn, window)} * 0))`;
export const errorRatio = (window, minRate = 0) =>
  `(${errorTotal('rate', window)} / ${requestTotal('rate', window)}) and on() (${requestTotal('rate', window)} > ${minRate})`;
export const availability = (window, minRequests = MIN_SLO_REQUESTS) =>
  `(1 - (${errorTotal('increase', window)} / ${requestTotal('increase', window)})) and on() (${requestTotal('increase', window)} >= ${minRequests})`;
export const errorBudgetRemaining = (window) =>
  `1 - ((1 - (${availability(window)})) / 0.005)`;
export const burnRate = (window) =>
  `(${errorRatio(window, MIN_ALERT_REQUEST_RATE)}) / 0.005`;
const poolUtilization = `max by (instance, job) (sum by (instance, job) (db_client_connection_count{db_client_connection_state="used"}) / sum by (instance, job) (db_client_connection_max))`;
const CHECKOUT = `${API},http_route="/api/v1/checkouts",http_request_method="POST",http_response_status_code=~"2.."`;

const HOST_CPU = '1 - avg by (instance) (rate(node_cpu_seconds_total{job="orderflow-hosts",mode="idle"}[5m]))';
const HOST_MEMORY = 'node_memory_MemAvailable_bytes{job="orderflow-hosts"} / node_memory_MemTotal_bytes{job="orderflow-hosts"}';
const HOST_DISK = 'node_filesystem_avail_bytes{job="orderflow-hosts"} / node_filesystem_size_bytes{job="orderflow-hosts"}';
const HTTPS_READY = 'min(httpcheck_status{job="orderflow-availability",http_status_class="2xx"})';
const PHYSICAL_BACKUP_AGE = 'max by (repository) (orderflow_pgbackrest_backup_age_seconds)';
const LOGICAL_BACKUP_AGE = 'time() - max(orderflow_logical_backup_last_success_timestamp_seconds)';
const LOGICAL_RESTORE_AGE = 'time() - max(orderflow_logical_restore_last_success_timestamp_seconds)';

// --- Dashboards --------------------------------------------------------------
panelId = 0;
const overview = dashboard(
  'orderflow-01-overview',
  '01 — System Overview',
  'Availability, throughput, errors, latency, worker health and infrastructure status.',
  layout([
    panel('API availability (30d, 5xx)', availability('30d'), {
      type: 'stat',
      unit: 'percentunit',
      thresholds: [
        [null, 'red'],
        [0.995, 'green'],
      ],
    }),
    panel(
      'Request rate',
      q(
        `sum by (job) (rate(http_server_request_duration_seconds_count{${API}}[$__rate_interval]))`,
        '{{job}}',
      ),
      { unit: 'reqps' },
    ),
    panel('5xx error ratio', q(errorRatio('$__rate_interval'), 'error ratio'), {
      unit: 'percentunit',
    }),
    panel(
      'API latency p95 (all routes)',
      q(p95('http_server_request_duration_seconds', API), 'p95'),
      { unit: 's' },
    ),
    panel(
      'Reporting instances (API and worker telemetry)',
      q(
        'count by (job) (target_info{service_namespace="orderflow"})',
        '{{job}}',
      ),
      { type: 'stat' },
    ),
    panel(
      'Worker heartbeat age',
      q(
        `time() - max by (instance) (orderflow_worker_heartbeat_seconds{${WORKER}})`,
        '{{instance}}',
      ),
      {
        unit: 's',
        thresholds: [
          [null, 'green'],
          [120, 'red'],
        ],
      },
    ),
    panel(
      'PostgreSQL pool utilization',
      q(poolUtilization, '{{job}} {{instance}}'),
      { unit: 'percentunit', max: 1 },
    ),
    panel('Redis errors / connection errors', [
      q(
        'sum by (job) (rate(redis_client_errors_total[$__rate_interval]))',
        'app redis {{job}}',
      ),
      q(
        'sum by (job) (rate(orderflow_redis_connection_errors_total[$__rate_interval]))',
        'queue redis {{job}}',
      ),
    ]),
    panel(
      'Oldest eligible outbox work',
      q('max(orderflow_outbox_oldest_eligible_age_seconds)', 'oldest eligible'),
      { unit: 's' },
    ),
    panel(
      'Dead-lettered deliveries',
      q('max(orderflow_outbox_dead_lettered)', 'dead letters'),
      {
        type: 'stat',
        thresholds: [
          [null, 'green'],
          [1, 'red'],
        ],
      },
    ),
    panel(
      'Gateway circuit state',
      q(
        'max by (orderflow_circuit_state) (orderflow_gateway_circuit_state)',
        '{{orderflow_circuit_state}}',
      ),
    ),
    panel(
      'Process CPU (cores)',
      q(
        'sum by (job, instance) (rate(process_cpu_time_seconds_total{service_namespace="orderflow"}[$__rate_interval]))',
        '{{job}} {{instance}}',
      ),
    ),
    panel('HTTPS readiness probe', HTTPS_READY, { type: 'stat' }),
    panel('TLS certificate remaining', 'min(httpcheck_tls_cert_remaining_seconds)', { unit: 's' }),
    panel('Host CPU use', q(HOST_CPU, '{{instance}}'), { unit: 'percentunit' }),
    panel('Host memory available', q(HOST_MEMORY, '{{instance}}'), {
      unit: 'percentunit',
    }),
    panel('Host disk available', q(HOST_DISK, '{{instance}} {{mountpoint}}'), {
      unit: 'percentunit',
    }),
  ]),
);

panelId = 0;
const http = dashboard(
  'orderflow-02-http',
  '02 — HTTP API',
  'RED metrics, endpoint latency, status codes, slow requests and error distribution.',
  layout([
    panel(
      'Requests by route',
      q(
        `sum by (http_route, http_request_method) (rate(http_server_request_duration_seconds_count{${API}}[$__rate_interval]))`,
        '{{http_request_method}} {{http_route}}',
      ),
      { unit: 'reqps' },
    ),
    panel(
      'Status codes',
      q(
        `sum by (http_response_status_code) (rate(http_server_request_duration_seconds_count{${API}}[$__rate_interval]))`,
        '{{http_response_status_code}}',
      ),
      { unit: 'reqps' },
    ),
    panel(
      '5xx by route',
      q(
        `sum by (http_route) (rate(http_server_request_duration_seconds_count{${API},http_response_status_code=~"5.."}[$__rate_interval]))`,
        '{{http_route}}',
      ),
      { unit: 'reqps' },
    ),
    panel(
      '4xx by route (client and business rejections)',
      q(
        `sum by (http_route, http_response_status_code) (rate(http_server_request_duration_seconds_count{${API},http_response_status_code=~"4.."}[$__rate_interval]))`,
        '{{http_route}} {{http_response_status_code}}',
      ),
      { unit: 'reqps' },
    ),
    panel(
      'Latency p95 by route',
      q(
        p95('http_server_request_duration_seconds', API, 'http_route'),
        '{{http_route}}',
      ),
      { unit: 's' },
    ),
    panel(
      'Latency p50 / p95 / p99',
      [
        q(
          `histogram_quantile(0.50, sum by (le) (rate(http_server_request_duration_seconds_bucket{${API}}[$__rate_interval])))`,
          'p50',
        ),
        q(p95('http_server_request_duration_seconds', API), 'p95'),
        q(
          `histogram_quantile(0.99, sum by (le) (rate(http_server_request_duration_seconds_bucket{${API}}[$__rate_interval])))`,
          'p99',
        ),
      ],
      { unit: 's' },
    ),
    panel(
      'Slowest routes (p95, top 10)',
      q(
        `topk(10, ${p95('http_server_request_duration_seconds', API, 'http_route')})`,
        '{{http_route}}',
      ),
      { unit: 's', type: 'bargauge' },
    ),
    panel(
      'Checkout creation p95 (objective 300 ms)',
      q(
        p95('http_server_request_duration_seconds', CHECKOUT),
        'POST /api/v1/checkouts',
      ),
      {
        unit: 's',
        thresholds: [
          [null, 'green'],
          [0.3, 'orange'],
          [0.5, 'red'],
        ],
      },
    ),
    panel(
      'Active requests',
      q(
        `sum by (instance) (http_server_active_requests{${API}})`,
        '{{instance}}',
      ),
    ),
    panel(
      'Outbound provider calls p95',
      q(
        p95(
          'http_client_request_duration_seconds',
          'service_namespace="orderflow"',
          'server_address',
        ),
        '{{server_address}}',
      ),
      { unit: 's' },
    ),
  ]),
);

panelId = 0;
const dataStores = dashboard(
  'orderflow-03-data',
  '03 — Database & Redis',
  'Pool saturation, waiting connections, database retries, Redis latency and failures.',
  layout([
    panel('Pool connections (used / idle / max)', [
      q(
        'sum by (job, instance, db_client_connection_state) (db_client_connection_count)',
        '{{job}} {{db_client_connection_state}}',
      ),
      q('sum by (job, instance) (db_client_connection_max)', '{{job}} max'),
    ]),
    panel('Pool utilization', q(poolUtilization, '{{job}} {{instance}}'), {
      unit: 'percentunit',
      max: 1,
      thresholds: [
        [null, 'green'],
        [0.85, 'red'],
      ],
    }),
    panel(
      'Waiting connection requests',
      q(
        'sum by (job, instance) (db_client_connection_pending_requests)',
        '{{job}} {{instance}}',
      ),
    ),
    panel(
      'Connection acquisition p95',
      q(
        p95(
          'orderflow_db_pool_acquire_duration_seconds',
          'service_namespace="orderflow"',
          'job',
        ),
        '{{job}}',
      ),
      { unit: 's' },
    ),
    panel(
      'PostgreSQL operation p95 by operation',
      q(
        p95(
          'db_client_operation_duration_seconds',
          'db_system_name="postgresql"',
          'db_operation_name',
        ),
        '{{db_operation_name}}',
      ),
      { unit: 's' },
    ),
    panel(
      'Transaction retries / exhausted',
      [
        q(
          'sum by (orderflow_db_scope, orderflow_db_retry_reason) (rate(orderflow_db_transaction_retries_total[$__rate_interval]))',
          'retry {{orderflow_db_scope}} {{orderflow_db_retry_reason}}',
        ),
        q(
          'sum by (orderflow_db_scope) (rate(orderflow_db_transaction_failures_total[$__rate_interval]))',
          'exhausted {{orderflow_db_scope}}',
        ),
      ],
      { unit: 'ops' },
    ),
    panel(
      'Redis command p95 (application Redis)',
      q(
        p95(
          'db_client_operation_duration_seconds',
          'db_system_name="redis"',
          'db_operation_name',
        ),
        '{{db_operation_name}}',
      ),
      { unit: 's' },
    ),
    panel(
      'Queue enqueue p95 (BullMQ Redis)',
      q(
        p95(
          'orderflow_queue_enqueue_duration_seconds',
          'service_namespace="orderflow"',
          'messaging_destination_name',
        ),
        '{{messaging_destination_name}}',
      ),
      { unit: 's' },
    ),
    panel('Redis errors', [
      q(
        'sum by (job, error_type) (rate(redis_client_errors_total[$__rate_interval]))',
        'app {{job}} {{error_type}}',
      ),
      q(
        'sum by (job) (rate(orderflow_redis_connection_errors_total[$__rate_interval]))',
        'queue {{job}}',
      ),
    ]),
    panel(
      'Redis connections',
      q('sum by (job) (redis_client_connection_count)', '{{job}}'),
    ),
    panel('PostgreSQL server connections', [
      q('postgresql_backends', 'active backends'),
      q('postgresql_connection_max', 'connection limit'),
    ]),
    panel('PostgreSQL database size', 'postgresql_db_size_bytes', { unit: 'bytes' }),
    panel('Redis memory use', [
      q('redis_memory_used_bytes', '{{job}} used'),
      q('redis_maxmemory_bytes', '{{job}} limit'),
    ], { unit: 'bytes' }),
    panel('Redis evictions and rejected connections', [
      q('rate(redis_keys_evicted_total[$__rate_interval])', '{{job}} evictions'),
      q('rate(redis_connections_rejected_total[$__rate_interval])', '{{job}} rejected connections'),
    ]),
    panel('Physical backup age by repository', q(PHYSICAL_BACKUP_AGE, 'repo {{repository}}'), { unit: 's' }),
    panel('Logical backup and restore age', [
      q(LOGICAL_BACKUP_AGE, 'backup'),
      q(LOGICAL_RESTORE_AGE, 'verified restore'),
    ], { unit: 's' }),
    panel('WAL archive backlog', 'orderflow_postgres_wal_archive_pending_segments'),
    panel('Oldest pending WAL file', 'orderflow_postgres_wal_archive_oldest_pending_seconds', { unit: 's' }),
    panel('WAL archive failures', 'increase(orderflow_postgres_wal_archive_failed_total[$__rate_interval])'),
  ]),
);

panelId = 0;
const workers = dashboard(
  'orderflow-04-workers',
  '04 — Workers & Messaging',
  'Queue backlog, eligible work age, scheduler health, retries, leases and dead letters. Global backlog gauges are aggregated with max().',
  layout([
    panel(
      'Queue occupancy (snapshot)',
      q(
        'max by (messaging_destination_name, orderflow_queue_state) (orderflow_queue_jobs)',
        '{{messaging_destination_name}} {{orderflow_queue_state}}',
      ),
    ),
    panel(
      'Job outcomes (cumulative rate)',
      q(
        'sum by (messaging_destination_name, orderflow_queue_job_outcome) (rate(orderflow_queue_job_outcomes_total[$__rate_interval]))',
        '{{messaging_destination_name}} {{orderflow_queue_job_outcome}}',
      ),
      { unit: 'ops' },
    ),
    panel(
      'Job duration p95',
      q(
        p95(
          'orderflow_queue_job_duration_seconds',
          WORKER,
          'messaging_destination_name',
        ),
        '{{messaging_destination_name}}',
      ),
      { unit: 's' },
    ),
    panel(
      'Worker concurrency utilization',
      q(
        'sum by (instance, messaging_destination_name) (orderflow_queue_worker_active_jobs) / sum by (instance, messaging_destination_name) (orderflow_queue_worker_concurrency)',
        '{{instance}} {{messaging_destination_name}}',
      ),
      { unit: 'percentunit', max: 1 },
    ),
    panel(
      'Stalled jobs',
      q(
        'sum by (messaging_destination_name) (increase(orderflow_queue_job_stalled_total[$__rate_interval]))',
        '{{messaging_destination_name}}',
      ),
    ),
    panel(
      'Outbox deliveries by state (due, backoff, scheduled, in flight, lease expired, dead lettered)',
      q(
        'max by (orderflow_outbox_state) (orderflow_outbox_deliveries)',
        '{{orderflow_outbox_state}}',
      ),
    ),
    panel(
      'Oldest expired delivery lease (repair-eligible)',
      q('max(orderflow_outbox_oldest_expired_lease_age_seconds)', 'age'),
      { unit: 's' },
    ),
    panel(
      'Oldest eligible / overdue outbox delivery',
      [
        q('max(orderflow_outbox_oldest_eligible_age_seconds)', 'oldest eligible'),
        q('max(orderflow_outbox_oldest_overdue_age_seconds)', 'oldest overdue'),
      ],
      {
        unit: 's',
        thresholds: [
          [null, 'green'],
          [30, 'red'],
        ],
      },
    ),
    panel(
      'Outbox dispatch & end-to-end latency p95',
      [
        q(p95('orderflow_outbox_dispatch_latency_seconds', WORKER), 'eligible first dispatch p95'),
        q(
          p95('orderflow_outbox_dispatch_recovery_latency_seconds', WORKER),
          'recovery dispatch p95',
        ),
        q(p95('orderflow_outbox_end_to_end_latency_seconds', WORKER), 'end-to-end p95'),
      ],
      { unit: 's' },
    ),
    panel(
      'Early scheduled dispatches',
      q(
        'sum by (orderflow_outbox_consumer) (rate(orderflow_outbox_early_dispatches_total[$__rate_interval]))',
        '{{orderflow_outbox_consumer}}',
      ),
      { unit: 'ops' },
    ),
    panel(
      'Messaging events',
      q(
        'sum by (orderflow_messaging_event) (rate(orderflow_messaging_events_total[$__rate_interval]))',
        '{{orderflow_messaging_event}}',
      ),
      { unit: 'ops' },
    ),
    panel(
      'Worker loop duration p95',
      q(
        p95(
          'orderflow_worker_loop_duration_seconds',
          WORKER,
          'orderflow_worker_loop',
        ),
        '{{orderflow_worker_loop}}',
      ),
      { unit: 's' },
    ),
    panel(
      'Worker loop failures',
      q(
        'sum by (orderflow_worker_loop) (rate(orderflow_worker_loop_failures_total[$__rate_interval]))',
        '{{orderflow_worker_loop}}',
      ),
      { unit: 'ops' },
    ),
    panel(
      'Backlog observation freshness',
      q(
        'time() - max by (orderflow_backlog_source) (orderflow_backlog_observation_last_success_seconds)',
        '{{orderflow_backlog_source}}',
      ),
      {
        unit: 's',
        thresholds: [
          [null, 'green'],
          [120, 'red'],
        ],
      },
    ),
    panel('Payment operations by state / overdue', [
      q(
        'max by (orderflow_payment_operation_state) (orderflow_payment_operations)',
        '{{orderflow_payment_operation_state}}',
      ),
      q('max(orderflow_payment_operations_overdue)', 'overdue'),
    ]),
    panel('Provider events by state / exhausted', [
      q(
        'max by (orderflow_payment_event_state) (orderflow_payment_provider_events)',
        '{{orderflow_payment_event_state}}',
      ),
      q('max(orderflow_payment_provider_events_exhausted)', 'exhausted'),
    ]),
    panel(
      'Backlog counts at observation cap (lower bounds)',
      q(
        'max by (orderflow_backlog_source, orderflow_backlog_metric) (orderflow_backlog_capped) > 0',
        '{{orderflow_backlog_source}} {{orderflow_backlog_metric}}',
      ),
    ),
    panel('Checkout expirations overdue', [
      q('max(orderflow_checkout_expiration_overdue)', 'overdue'),
      q(
        'max(orderflow_checkout_expiration_oldest_overdue_age_seconds)',
        'oldest lateness (s)',
      ),
    ]),
  ]),
);

panelId = 0;
const commerce = dashboard(
  'orderflow-05-commerce',
  '05 — Commerce & Payments',
  'Checkout outcomes, captures, applied payments, pending refunds, reconciliation and review states. Committed transitions only; not a financial ledger.',
  layout([
    panel(
      'Checkout transitions',
      q(
        'sum by (orderflow_transition) (rate(orderflow_checkout_transitions_total[$__rate_interval]))',
        '{{orderflow_transition}}',
      ),
      { unit: 'ops' },
    ),
    panel(
      'Inventory outcomes',
      q(
        'sum by (orderflow_outcome) (rate(orderflow_inventory_outcomes_total[$__rate_interval]))',
        '{{orderflow_outcome}}',
      ),
      { unit: 'ops' },
    ),
    panel(
      'Payment transitions',
      q(
        'sum by (orderflow_transition) (rate(orderflow_payment_transitions_total[$__rate_interval]))',
        '{{orderflow_transition}}',
      ),
      { unit: 'ops' },
    ),
    panel(
      'Refund transitions',
      q(
        'sum by (orderflow_transition) (rate(orderflow_refund_transitions_total[$__rate_interval]))',
        '{{orderflow_transition}}',
      ),
      { unit: 'ops' },
    ),
    panel('Unresolved refunds by state / oldest age', [
      q(
        'max by (orderflow_refund_state) (orderflow_refunds)',
        '{{orderflow_refund_state}}',
      ),
      q('max(orderflow_refund_oldest_unresolved_age_seconds)', 'oldest (s)'),
    ]),
    panel(
      'Payments requiring review',
      q('max(orderflow_payment_review_required)', 'review required'),
      {
        type: 'stat',
        thresholds: [
          [null, 'green'],
          [1, 'orange'],
        ],
      },
    ),
    panel(
      'Reconciliation outcomes',
      q(
        'sum by (orderflow_outcome) (rate(orderflow_payment_reconciliations_total[$__rate_interval]))',
        '{{orderflow_outcome}}',
      ),
      { unit: 'ops' },
    ),
    panel(
      'Gateway calls by outcome',
      q(
        'sum by (orderflow_payment_provider, orderflow_gateway_outcome) (rate(orderflow_gateway_calls_total[$__rate_interval]))',
        '{{orderflow_payment_provider}} {{orderflow_gateway_outcome}}',
      ),
      { unit: 'ops' },
    ),
    panel(
      'Gateway latency p95',
      q(
        p95(
          'orderflow_gateway_call_duration_seconds',
          'service_namespace="orderflow"',
          'orderflow_payment_provider',
        ),
        '{{orderflow_payment_provider}}',
      ),
      { unit: 's' },
    ),
    panel('Circuit breaker', [
      q(
        'max by (orderflow_circuit_state) (orderflow_gateway_circuit_state)',
        'state {{orderflow_circuit_state}}',
      ),
      q(
        'sum(rate(orderflow_gateway_circuit_rejections_total[$__rate_interval]))',
        'rejections/s',
      ),
    ]),
    panel(
      'Checkout expiration lateness p95 (objective 30 s)',
      q(
        p95(
          'orderflow_checkout_expiration_lateness_seconds',
          'service_namespace="orderflow"',
        ),
        'p95',
      ),
      { unit: 's' },
    ),
    panel(
      'Checkout creation p95',
      q(p95('http_server_request_duration_seconds', CHECKOUT), 'p95'),
      { unit: 's' },
    ),
  ]),
);

panelId = 0;
const slo = dashboard(
  'orderflow-06-slo',
  '06 — SLO & Reliability',
  'Service indicators, error budgets, SLO compliance, overdue work and active alerts. Latency targets are hypotheses until validated.',
  layout([
    panel('Availability 30d (target 99.5 %)', availability('30d'), {
      type: 'stat',
      unit: 'percentunit',
      thresholds: [
        [null, 'red'],
        [0.995, 'green'],
      ],
    }),
    panel('Error budget remaining (30d)', errorBudgetRemaining('30d'), {
      type: 'stat',
      unit: 'percentunit',
      thresholds: [
        [null, 'red'],
        [0.25, 'orange'],
        [0.5, 'green'],
      ],
    }),
    panel(
      'Burn rate (1h / 6h) vs 0.5 % budget',
      [q(burnRate('1h'), '1h burn'), q(burnRate('6h'), '6h burn')],
      {
        thresholds: [
          [null, 'green'],
          [6, 'orange'],
          [14.4, 'red'],
        ],
      },
    ),
    panel(
      'Checkout creation p95 vs 300 ms',
      q(p95('http_server_request_duration_seconds', CHECKOUT), 'p95'),
      {
        unit: 's',
        thresholds: [
          [null, 'green'],
          [0.3, 'red'],
        ],
      },
    ),
    panel(
      'Eligible dispatch p95 vs 5 s',
      q(p95('orderflow_outbox_dispatch_latency_seconds', WORKER), 'p95'),
      {
        unit: 's',
        thresholds: [
          [null, 'green'],
          [5, 'red'],
        ],
      },
    ),
    panel(
      'Expiration lateness p95 vs 30 s',
      q(
        p95(
          'orderflow_checkout_expiration_lateness_seconds',
          'service_namespace="orderflow"',
        ),
        'p95',
      ),
      {
        unit: 's',
        thresholds: [
          [null, 'green'],
          [30, 'red'],
        ],
      },
    ),
    panel(
      'Financial invariant guards (must be 0)',
      q(
        'max by (orderflow_invariant) (orderflow_invariant_unguarded)',
        '{{orderflow_invariant}}',
      ),
      {
        type: 'stat',
        thresholds: [
          [null, 'green'],
          [1, 'red'],
        ],
      },
    ),
    panel('Overdue durable work', [
      q(
        'max(orderflow_outbox_oldest_eligible_age_seconds)',
        'oldest eligible outbox (s)',
      ),
      q(
        'max(orderflow_checkout_expiration_oldest_overdue_age_seconds)',
        'oldest overdue expiration (s)',
      ),
      q('max(orderflow_payment_operations_overdue)', 'overdue payment ops'),
      q(
        'max(orderflow_refund_oldest_unresolved_age_seconds)',
        'oldest pending refund (s)',
      ),
    ]),
    {
      ...panel('Active alerts', [], { type: 'alertlist' }),
      targets: [],
      options: {
        showOptions: 'current',
        maxItems: 20,
        sortOrder: 1,
        dashboardAlerts: false,
        alertName: '',
        dashboardTitle: '',
        tags: [],
        stateFilter: { firing: true, pending: true, noData: true, error: true },
      },
    },
  ]),
);

panelId = 0;
const perfLoad = dashboard(
  'orderflow-performance-load',
  '07 — Performance & Load Testing',
  'k6 load generator throughput/latency/drops paired with API & worker saturation, PostgreSQL pool contention, and durable backlog drainage.',
  layout([
    panel('Offered & achieved HTTP throughput (k6 vs API)', [
      q(
        'sum by (scenario) (rate(k6_http_reqs_total[$__rate_interval]))',
        'k6 HTTP req/s ({{scenario}})',
      ),
      q(
        `sum(rate(http_server_request_duration_seconds_count{${API}}[$__rate_interval]))`,
        'API HTTP req/s',
      ),
    ], { unit: 'reqps' }),
    panel('Business workflows & checkouts per second', [
      q(
        'sum by (workflow) (rate(k6_orderflow_workflow_iterations_total_total[$__rate_interval]))',
        'workflow/s ({{workflow}})',
      ),
      q(
        'sum by (workflow) (rate(k6_orderflow_checkout_success_total_total[$__rate_interval]))',
        'checkouts/s ({{workflow}})',
      ),
      q('max(k6_vus)', 'active k6 VUs'),
    ], { unit: 'ops' }),
    panel('Request & workflow latency (k6 & API)', [
      q('max(k6_http_req_duration_p95)', 'k6 HTTP p95 (ms)'),
      q('max(k6_http_req_duration_p99)', 'k6 HTTP p99 (ms)'),
      q(
        'max(k6_orderflow_workflow_duration_ms_p95)',
        'k6 workflow p95 (ms)',
      ),
      q(
        'max(k6_orderflow_checkout_duration_ms_p95)',
        'k6 checkout p95 (ms)',
      ),
      q(
        `${p95('http_server_request_duration_seconds', API)} * 1000`,
        'API HTTP p95 (ms)',
      ),
    ], { unit: 'ms' }),
    panel('Dropped iterations (load generator shortfall)', [
      q(
        'sum by (scenario) (rate(k6_dropped_iterations_total[$__rate_interval]))',
        'dropped/s ({{scenario}})',
      ),
    ], {
      unit: 'ops',
      thresholds: [
        [null, 'green'],
        [0.01, 'red'],
      ],
    }),
    panel('Errors, conflicts & rate-limit responses', [
      q(
        'sum(rate(k6_orderflow_unexpected_failures_total_total[$__rate_interval]))',
        'k6 unexpected failures/s',
      ),
      q(
        'sum(rate(k6_orderflow_business_conflicts_total_total[$__rate_interval]))',
        'k6 expected conflicts/s',
      ),
      q(
        'sum(rate(k6_orderflow_rate_limited_total_total[$__rate_interval]))',
        'k6 429 rate-limited/s',
      ),
      q(errorRatio('$__rate_interval'), 'API 5xx error ratio'),
    ], { unit: 'ops' }),
    panel('API & worker CPU & memory', [
      q(
        'sum by (job, instance) (rate(process_cpu_time_seconds_total[$__rate_interval]))',
        'CPU cores ({{job}} {{instance}})',
      ),
      q(
        'max by (job, instance) (process_memory_usage_bytes) / (1024 * 1024)',
        'RSS MiB ({{job}} {{instance}})',
      ),
      q(
        'max by (job, instance) (nodejs_eventloop_delay_p99_seconds) * 1000',
        'Event loop p99 ms ({{job}} {{instance}})',
      ),
    ]),
    panel('Database pool & transaction contention', [
      q(
        'sum by (job, instance, db_client_connection_state) (db_client_connection_count)',
        'pool {{job}} {{instance}} {{db_client_connection_state}}',
      ),
      q(
        'sum by (job, instance) (db_client_connection_pending_requests)',
        'waiting {{job}} {{instance}}',
      ),
      q(
        'sum by (orderflow_db_retry_reason) (rate(orderflow_db_transaction_retries_total[$__rate_interval]))',
        'tx retries/s ({{orderflow_db_retry_reason}})',
      ),
    ]),
    panel('Queue & durable backlog drainage', [
      q(
        'max by (messaging_destination_name, orderflow_queue_state) (orderflow_queue_jobs)',
        'queue {{messaging_destination_name}} {{orderflow_queue_state}}',
      ),
      q(
        'max by (orderflow_outbox_state) (orderflow_outbox_deliveries)',
        'outbox {{orderflow_outbox_state}}',
      ),
      q(
        'max(orderflow_outbox_oldest_eligible_age_seconds)',
        'outbox oldest eligible (s)',
      ),
      q(
        'max(orderflow_payment_provider_events_oldest_due_age_seconds)',
        'provider event oldest due (s)',
      ),
    ]),
  ]),
);

// --- Alert rules (Grafana unified alerting provisioning) -------------------------
function rule(
  uid,
  title,
  expr,
  {
    threshold,
    op = 'gt',
    forDuration,
    severity,
    noData = 'OK',
    summary,
    description,
    runbook,
    runbookUrl,
  },
) {
  return {
    uid,
    title,
    condition: 'C',
    data: [
      {
        refId: 'A',
        relativeTimeRange: { from: 600, to: 0 },
        datasourceUid: 'prometheus',
        model: {
          refId: 'A',
          expr,
          instant: true,
          intervalMs: 1000,
          maxDataPoints: 43200,
        },
      },
      {
        refId: 'B',
        datasourceUid: '__expr__',
        model: {
          refId: 'B',
          type: 'reduce',
          expression: 'A',
          reducer: 'last',
          settings: { mode: 'dropNN' },
        },
      },
      {
        refId: 'C',
        datasourceUid: '__expr__',
        model: {
          refId: 'C',
          type: 'threshold',
          expression: 'B',
          conditions: [{ evaluator: { type: op, params: [threshold] } }],
        },
      },
    ],
    noDataState: noData,
    execErrState: 'Error',
    for: forDuration,
    labels: { severity, service: 'orderflow' },
    annotations: {
      summary,
      description,
      runbook_url: runbookUrl ?? `${RUNBOOKS}/${runbook}.md`,
    },
    isPaused: false,
  };
}

const alertRules = {
  apiVersion: 1,
  groups: [
    {
      orgId: 1,
      name: 'orderflow-api',
      folder: 'OrderFlow',
      interval: '1m',
      rules: [
        rule(
          'of-api-error-rate',
          'API error rate high',
          errorRatio('5m', MIN_ALERT_REQUEST_RATE),
          {
            threshold: 0.01,
            forDuration: '5m',
            severity: 'critical',
            summary: 'API 5xx ratio above 1 % for 5 minutes',
            description:
              'Server errors exceed 1 % of requests with at least 0.1 req/s. Business rejections (4xx) are excluded. No traffic evaluates as OK; missing telemetry is covered by the telemetry-missing alert.',
            runbook: 'api-errors',
          },
        ),
        rule(
          'of-api-burn-fast',
          'API error budget fast burn',
          `(${burnRate('1h')}) and on() ((${burnRate('5m')}) > 14.4)`,
          {
            threshold: 14.4,
            forDuration: '2m',
            severity: 'critical',
            summary:
              'Error budget burning 14.4x faster than sustainable (1 h and 5 m)',
            description:
              'Multi-window burn rate against the 99.5 % availability SLO, with the traffic guard applied to both windows. At this rate 2 % of the 30-day budget is spent per hour.',
            runbook: 'api-errors',
          },
        ),
        rule(
          'of-api-telemetry-missing',
          'API telemetry missing',
          `count(last_over_time(process_memory_usage_bytes{${API}}[2m]))`,
          {
            threshold: 1,
            op: 'lt',
            forDuration: '2m',
            severity: 'critical',
            noData: 'Alerting',
            summary: 'No telemetry from any API instance for 2 minutes',
            description:
              'Independent of the worker heartbeat. Either every API instance is down or its telemetry export is failing; availability panels show no data instead of 100 %.',
            runbook: 'telemetry-unavailable',
          },
        ),
        rule(
          'of-checkout-latency',
          'Checkout latency high',
          `${p95('http_server_request_duration_seconds', CHECKOUT).replaceAll('$__rate_interval', '5m')} and on() (sum(rate(http_server_request_duration_seconds_count{${CHECKOUT}}[10m])) > 0.02)`,
          {
            threshold: 0.5,
            forDuration: '10m',
            severity: 'warning',
            summary: 'Checkout creation p95 above 500 ms for 10 minutes',
            description:
              'Successful checkout creation p95 exceeds 500 ms (objective 300 ms). Requires sufficient traffic.',
            runbook: 'database-saturation',
          },
        ),
        rule(
          'of-db-pool-saturation',
          'Database pool saturation',
          poolUtilization,
          {
            threshold: 0.85,
            forDuration: '5m',
            severity: 'warning',
            summary: 'PostgreSQL pool above 85 % utilization for 5 minutes',
            description: 'Used connections / pool max per instance.',
            runbook: 'database-saturation',
          },
        ),
      ],
    },
    {
      orgId: 1,
      name: 'orderflow-durable-work',
      folder: 'OrderFlow',
      interval: '1m',
      rules: [
        rule(
          'of-outbox-overdue',
          'Outbox backlog overdue',
          'max(orderflow_outbox_oldest_eligible_age_seconds)',
          {
            threshold: 30,
            forDuration: '2m',
            severity: 'warning',
            summary:
              'Oldest eligible outbox delivery older than 30 s for 2 minutes',
            description:
              'Eligible deliveries (available and not backing off) are not being dispatched. Future-scheduled deliveries are excluded.',
            runbook: 'outbox-backlog',
          },
        ),
        rule(
          'of-expiration-overdue',
          'Checkout expiration overdue',
          'max(orderflow_checkout_expiration_oldest_overdue_age_seconds)',
          {
            threshold: 60,
            forDuration: '1m',
            severity: 'warning',
            summary: 'Pending checkout past its deadline by more than 60 s',
            description:
              'Reservations are held beyond their expiration; inventory stays reserved.',
            runbook: 'worker-stalled',
          },
        ),
        rule(
          'of-dead-letters',
          'Dead-letter backlog',
          'max(orderflow_outbox_dead_lettered)',
          {
            threshold: 0,
            forDuration: '1m',
            severity: 'warning',
            summary: 'Unresolved dead-lettered outbox deliveries',
            description:
              'At least one delivery exhausted its processing attempts. Investigate before replaying with the CLI.',
            runbook: 'outbox-backlog',
          },
        ),
        rule(
          'of-payment-reconciliation-overdue',
          'Payment reconciliation overdue',
          'max(orderflow_payment_operations_overdue)',
          {
            threshold: 0,
            forDuration: '5m',
            severity: 'critical',
            summary:
              'Gateway operations past their scheduled execution for over 5 minutes',
            description:
              'Recovery deadline: work due longer than two scheduler intervals plus 5 minutes. Retry backoff is not overdue.',
            runbook: 'payment-reconciliation',
          },
        ),
        rule(
          'of-refund-overdue',
          'Refund overdue',
          'max(orderflow_refund_oldest_unresolved_age_seconds)',
          {
            threshold: 900,
            forDuration: '5m',
            severity: 'critical',
            summary: 'Compensating refund outstanding for more than 15 minutes',
            description:
              'Compensation deadline: a requested/processing refund older than 15 minutes.',
            runbook: 'refund-overdue',
          },
        ),
        rule(
          'of-circuit-open',
          'Gateway circuit open',
          'max(orderflow_gateway_circuit_state{orderflow_circuit_state="open"})',
          {
            threshold: 0,
            forDuration: '2m',
            severity: 'warning',
            summary: 'Payment gateway circuit open for 2 minutes',
            description:
              'Provider calls are rejected locally; durable work is deferred, not lost.',
            runbook: 'payment-reconciliation',
          },
        ),
      ],
    },
    {
      orgId: 1,
      name: 'orderflow-telemetry-and-invariants',
      folder: 'OrderFlow',
      interval: '1m',
      rules: [
        rule(
          'of-worker-telemetry-missing',
          'Worker telemetry missing',
          `time() - max(orderflow_worker_heartbeat_seconds{${WORKER}})`,
          {
            threshold: 120,
            forDuration: '2m',
            severity: 'critical',
            noData: 'Alerting',
            summary: 'No worker heartbeat for 2 minutes',
            description:
              'Either every worker is down or telemetry export is failing. Absent data alerts.',
            runbook: 'telemetry-unavailable',
          },
        ),
        rule(
          'of-backlog-observation-stale',
          'Backlog observation stale',
          // Every expected source needs a recent success: a source that never
          // succeeded reports 0, and one with no series at all hits absent().
          `max(time() - max by (orderflow_backlog_source) (orderflow_backlog_observation_last_success_seconds)${['outbox', 'checkout', 'payments', 'invariants'].map((source) => ` or (absent(orderflow_backlog_observation_last_success_seconds{orderflow_backlog_source="${source}"}) * 1e9)`).join('')})`,
          {
            threshold: 120,
            forDuration: '2m',
            severity: 'warning',
            noData: 'Alerting',
            summary: 'No successful backlog observation within 2 minutes',
            description:
              'Backlog gauges are missing or stale; durable backlog alerts cannot be trusted.',
            runbook: 'telemetry-unavailable',
          },
        ),
        rule(
          'of-financial-invariant',
          'Financial invariant violation',
          'max(orderflow_invariant_unguarded)',
          {
            threshold: 0,
            forDuration: '0s',
            severity: 'critical',
            summary: 'A financial uniqueness guard is missing or invalid',
            description:
              'Duplicate payments, refunds or inventory consumption are no longer prevented by PostgreSQL. Run the audit queries in docs/observability/slo.md. No automatic action is taken.',
            runbook: 'payment-reconciliation',
          },
        ),
      ],
    },
  ],
};

const productionRules = {
  apiVersion: 1,
  groups: [
    {
      orgId: 1,
      name: 'orderflow-production-infrastructure',
      interval: '1m',
      folder: 'OrderFlow',
      rules: [
        ['https-probe', 'HTTPS readiness unavailable', HTTPS_READY, 1, 'lt', '2m', 'critical'],
        ['tls-expiry', 'TLS certificate expiry close', 'min(httpcheck_tls_cert_remaining_seconds)', 14 * 86400, 'lt', '15m', 'warning'],
        ['host-cpu', 'Host CPU use high', HOST_CPU, 0.90, 'gt', '15m', 'warning'],
        ['host-memory', 'Host available memory low', HOST_MEMORY, 0.10, 'lt', '10m', 'warning'],
        ['host-disk', 'Host available disk low', HOST_DISK, 0.15, 'lt', '10m', 'critical'],
        ['hosts-missing', 'Host exporter unreachable', 'min(up{job="orderflow-hosts"} or (absent(up{job="orderflow-hosts",instance="app-host"}) * 0) or (absent(up{job="orderflow-hosts",instance="database-host"}) * 0))', 1, 'lt', '5m', 'critical'],
        ['postgres-missing', 'PostgreSQL metrics unavailable', 'count(postgresql_backends)', 1, 'lt', '5m', 'critical'],
        ['redis-missing', 'Redis metrics unavailable', 'count(redis_memory_used_bytes{job=~"orderflow-redis-(application|queue)"})', 2, 'lt', '5m', 'critical'],
        ['pgbackrest-missing', 'Physical backup monitoring failed', 'min(orderflow_pgbackrest_metrics_collection_success)', 1, 'lt', '5m', 'critical'],
        ['pgbackrest-freshness', 'Physical backup metrics stale', 'time() - max(node_textfile_mtime_seconds{backup_report="orderflow_pgbackrest"})', 300, 'gt', '5m', 'critical'],
        ['pgbackrest-unhealthy', 'Physical backup repository unhealthy', 'min(orderflow_pgbackrest_repository_healthy)', 1, 'lt', '5m', 'critical'],
        ['pgbackrest-age', 'Physical backup overdue', PHYSICAL_BACKUP_AGE, 26 * 3600, 'gt', '5m', 'critical'],
        ['wal-backlog', 'WAL archive backlog aging', 'max(orderflow_postgres_wal_archive_oldest_pending_seconds)', 300, 'gt', '5m', 'critical'],
        ['logical-backup-age', 'Logical backup overdue', LOGICAL_BACKUP_AGE, 26 * 3600, 'gt', '5m', 'critical'],
        ['logical-restore-age', 'Logical restore rehearsal overdue', LOGICAL_RESTORE_AGE, 8 * 86400, 'gt', '5m', 'warning'],
      ].map(([id, title, expr, threshold, op, forDuration, severity]) =>
        rule(`of-prod-${id}`, title, expr, {
          threshold, op, forDuration, severity, noData: 'Alerting',
          summary: title,
          description: 'Review the affected series and the production observability runbook.',
          runbookUrl: 'https://github.com/adnanalmahmut/order-flow/blob/main/docs/production/observability.md',
        }),
      ),
    },
  ],
};

// Local placeholder receiver: notifications only, never automated actions.
// Replace the webhook URL with the team's paging integration per environment.
const policies = {
  apiVersion: 1,
  contactPoints: [
    {
      orgId: 1,
      name: 'orderflow-operators',
      receivers: [
        {
          uid: 'orderflow-operators-webhook',
          type: 'webhook',
          disableResolveMessage: false,
          settings: {
            url: 'http://127.0.0.1:9/orderflow-alerts',
            httpMethod: 'POST',
          },
        },
      ],
    },
  ],
  policies: [
    {
      orgId: 1,
      receiver: 'orderflow-operators',
      group_by: ['grafana_folder', 'alertname', 'severity'],
      group_wait: '30s',
      group_interval: '5m',
      repeat_interval: '4h',
      routes: [
        {
          receiver: 'orderflow-operators',
          object_matchers: [['severity', '=', 'critical']],
          group_wait: '10s',
          repeat_interval: '1h',
        },
      ],
    },
  ],
};

const outputs = {
  'dashboards/01-system-overview.json': overview,
  'dashboards/02-http-api.json': http,
  'dashboards/03-database-redis.json': dataStores,
  'dashboards/04-workers-messaging.json': workers,
  'dashboards/05-commerce-payments.json': commerce,
  'dashboards/06-slo-reliability.json': slo,
  'dashboards/07-performance-load.json': perfLoad,
  'alerting/orderflow-alert-rules.json': alertRules,
  'alerting/orderflow-production-alert-rules.json': productionRules,
  'alerting/orderflow-notification-policies.json': policies,
};
for (const [file, content] of Object.entries(outputs)) {
  const target = join(root, file);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, `${JSON.stringify(content, null, 2)}\n`);
}
console.log(`Wrote ${Object.keys(outputs).length} files`);
