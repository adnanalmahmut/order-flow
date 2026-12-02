#!/usr/bin/env node
// End-to-end smoke test against the real local LGTM stack.
//
// Prerequisites: `pnpm infra:dev:up` (PostgreSQL + Redis, migrated database),
// `pnpm observability:up` and `pnpm build`. Starts the compiled API and
// worker with telemetry enabled, generates traffic, then verifies that data
// actually landed in Prometheus, Tempo and Loki (not just that exporters got
// HTTP 200s), that trace <-> log correlation works, that dashboards and alert
// rules are provisioned and healthy, and that every metric referenced by a
// dashboard or alert exists as an exported series.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, '../..');
const apiDir = join(repo, 'apps/api');
const GRAFANA = process.env.SMOKE_GRAFANA_URL ?? 'http://127.0.0.1:3000';
const PROMETHEUS = process.env.SMOKE_PROMETHEUS_URL ?? 'http://127.0.0.1:9090';
const TEMPO = process.env.SMOKE_TEMPO_URL ?? 'http://127.0.0.1:3200';
const LOKI = process.env.SMOKE_LOKI_URL ?? 'http://127.0.0.1:3100';
const OTLP = process.env.SMOKE_OTLP_ENDPOINT ?? 'http://127.0.0.1:4318';
const PORT = Number(process.env.SMOKE_API_PORT ?? 4091);
const runId = randomUUID().slice(0, 8);

// Event-driven series appear only after the corresponding business activity
// (or failure). They are validated against the metrics catalog by unit tests.
const EVENT_DRIVEN = new Set([
  'orderflow_checkout_transitions_total',
  'orderflow_inventory_outcomes_total',
  'orderflow_payment_transitions_total',
  'orderflow_payment_reconciliations_total',
  'orderflow_refund_transitions_total',
  'orderflow_gateway_calls_total',
  'orderflow_gateway_call_duration_seconds_bucket',
  'orderflow_gateway_circuit_rejections_total',
  'orderflow_messaging_events_total',
  'orderflow_outbox_early_dispatches_total',
  'orderflow_outbox_dispatch_latency_seconds_bucket',
  'orderflow_outbox_dispatch_recovery_latency_seconds_bucket',
  'orderflow_outbox_end_to_end_latency_seconds_bucket',
  'orderflow_checkout_expiration_lateness_seconds_bucket',
  'orderflow_db_transaction_retries_total',
  'orderflow_db_transaction_failures_total',
  'orderflow_queue_job_outcomes_total',
  'orderflow_queue_job_duration_seconds_bucket',
  'orderflow_queue_job_stalled_total',
  'orderflow_queue_worker_active_jobs',
  'orderflow_queue_enqueue_duration_seconds_bucket',
  'orderflow_redis_connection_errors_total',
  'orderflow_worker_loop_failures_total',
  'redis_client_errors_total',
  'http_client_request_duration_seconds_bucket',
]);

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(
    `${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`,
  );
}

async function json(url, init) {
  const response = await fetch(url, init);
  if (!response.ok) throw new Error(`${url} -> ${response.status}`);
  return response.json();
}

async function waitFor(label, probe, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try {
      last = await probe();
      if (last) return last;
    } catch (error) {
      last = error;
    }
    await new Promise((r) => setTimeout(r, 1_000));
  }
  throw new Error(
    `Timed out waiting for ${label}: ${last instanceof Error ? last.message : ''}`,
  );
}

function start(label, script, instanceId) {
  const child = spawn(process.execPath, [join(apiDir, 'dist', script)], {
    cwd: apiDir,
    stdio: ['ignore', 'ignore', 'inherit'],
    env: {
      NODE_ENV: 'development',
      DATABASE_URL: 'postgresql://postgres:postgres@localhost:5432/order_flow',
      REDIS_URL: 'redis://:local-development-redis-password@localhost:6379',
      BETTER_AUTH_SECRET: 'development-only-change-me-at-least-32-characters',
      BETTER_AUTH_URL: `http://localhost:${PORT}`,
      TRUSTED_ORIGINS: 'http://localhost:3000',
      MAIL_TRANSPORT: 'local',
      MAIL_FROM: 'no-reply@example.test',
      MAIL_DIRECTORY: 'var/mail',
      LOG_LEVEL: 'info',
      ...process.env,
      PORT: String(PORT),
      WORKER_CONSUMERS_ENABLED: 'true',
      OTEL_SDK_DISABLED: 'false',
      OTEL_EXPORTER_OTLP_ENDPOINT: OTLP,
      OTEL_EXPORTER_OTLP_PROTOCOL: 'http/protobuf',
      OTEL_TRACES_SAMPLER: 'parentbased_always_on',
      OTEL_BSP_SCHEDULE_DELAY: '500',
      OTEL_METRIC_EXPORT_INTERVAL: '2000',
      OTEL_SERVICE_INSTANCE_ID: instanceId,
      ORDERFLOW_BACKLOG_OBSERVATION_INTERVAL_MS: '5000',
    },
  });
  child.on('exit', (code, signal) => {
    if (code && code !== 0)
      console.error(`${label} exited with ${code ?? signal}`);
  });
  return child;
}

const PROMQL_WORDS = new Set([
  'sum',
  'max',
  'min',
  'avg',
  'count',
  'rate',
  'increase',
  'irate',
  'topk',
  'histogram_quantile',
  'by',
  'without',
  'on',
  'and',
  'or',
  'unless',
  'time',
  'vector',
  'absent',
  'absent_over_time',
  'last_over_time',
  'le',
  'bool',
  'offset',
]);

function allExpressions() {
  const exprs = [];
  const dashboards = join(here, 'grafana/dashboards');
  for (const file of readdirSync(dashboards)) {
    const dashboard = JSON.parse(readFileSync(join(dashboards, file), 'utf8'));
    for (const p of dashboard.panels)
      for (const t of p.targets ?? []) exprs.push(t.expr);
  }
  const rules = JSON.parse(
    readFileSync(
      join(here, 'grafana/alerting/orderflow-alert-rules.json'),
      'utf8',
    ),
  );
  for (const group of rules.groups)
    for (const r of group.rules) exprs.push(r.data[0].model.expr);
  return exprs;
}

function referencedMetrics() {
  const names = new Set();
  for (const expr of allExpressions()) {
    const withoutSelectors = expr
      .replace(/\{[^}]*\}/g, '{}')
      .replace(/"[^"]*"/g, '""')
      .replace(
        /\b(by|without|on|ignoring|group_left|group_right)\s*\([^)]*\)/g,
        '',
      );
    for (const match of withoutSelectors.matchAll(
      /\b([a-z_][a-z0-9_]*)\b(?=\s*(\{|\[|\)|$|\s*[/*+-]|\s*>|\s*,))/g,
    )) {
      const name = match[1];
      if (!PROMQL_WORDS.has(name) && name.includes('_')) names.add(name);
    }
  }
  return [...names].sort();
}

const apiInstance = `smoke-api-${runId}`;
const workerInstance = `smoke-worker-${runId}`;
const api = start('api', 'main.js', apiInstance);
const worker = start('worker', 'worker.main.js', workerInstance);

try {
  check(
    'compose stack healthy',
    (await json(`${GRAFANA}/api/health`)).database === 'ok',
  );
  await waitFor(
    'API ready',
    async () => (await fetch(`http://127.0.0.1:${PORT}/api/health/ready`)).ok,
  );

  for (let i = 0; i < 20; i++) {
    await fetch(`http://127.0.0.1:${PORT}/api/v1/stores`, {
      headers: { 'x-request-id': `smoke-${runId}-${i}` },
    });
    await fetch(`http://127.0.0.1:${PORT}/api/v1/stores/missing-${runId}`);
  }

  // Prometheus: per-instance series exist.
  const httpSeries = await waitFor('API metrics in Prometheus', async () => {
    const r = await json(
      `${PROMETHEUS}/api/v1/query?query=${encodeURIComponent(`sum(http_server_request_duration_seconds_count{instance="${apiInstance}"})`)}`,
    );
    return Number(r.data.result[0]?.value[1] ?? 0) > 0 ? r : null;
  });
  check('HTTP metrics ingested', Boolean(httpSeries));
  await waitFor('worker heartbeat in Prometheus', async () => {
    const r = await json(
      `${PROMETHEUS}/api/v1/query?query=${encodeURIComponent(`orderflow_worker_heartbeat_seconds{instance="${workerInstance}"}`)}`,
    );
    return r.data.result.length > 0;
  });
  check('worker metrics ingested', true);
  await waitFor('backlog gauges in Prometheus', async () => {
    const r = await json(
      `${PROMETHEUS}/api/v1/query?query=${encodeURIComponent(`orderflow_outbox_eligible{instance="${workerInstance}"}`)}`,
    );
    return r.data.result.length > 0;
  });
  check('durable backlog gauges ingested', true);

  // Every dashboard/alert metric exists (or is event-driven).
  const names = new Set(
    (await json(`${PROMETHEUS}/api/v1/label/__name__/values`)).data,
  );
  const referenced = referencedMetrics();
  const missing = referenced.filter(
    (n) => !names.has(n) && !EVENT_DRIVEN.has(n),
  );
  check(
    `dashboard/alert metric names exist (${referenced.length} referenced)`,
    missing.length === 0,
    missing.join(', '),
  );

  // Every dashboard and alert expression parses and executes.
  const queryErrors = [];
  for (const expr of allExpressions()) {
    const concrete = expr.replaceAll('$__rate_interval', '1m');
    const response = await fetch(
      `${PROMETHEUS}/api/v1/query?query=${encodeURIComponent(concrete)}`,
    );
    if (!response.ok) queryErrors.push(`${response.status}: ${concrete}`);
  }
  check(
    'dashboard/alert queries execute in Prometheus',
    queryErrors.length === 0,
    queryErrors.join('; '),
  );

  // Healthy traffic without any 5xx series evaluates to 0, not "no data".
  const overview = JSON.parse(
    readFileSync(
      join(here, 'grafana/dashboards/01-system-overview.json'),
      'utf8',
    ),
  );
  const ratioExpr = overview.panels
    .find((p) => p.title === '5xx error ratio')
    .targets[0].expr.replaceAll('$__rate_interval', '5m');
  // Keep traffic flowing: with no recent requests the guard correctly
  // reports insufficient traffic (no result) instead of a ratio.
  let ratio = { data: { result: [] } };
  try {
    ratio = await waitFor(
      'healthy error ratio',
      async () => {
        await fetch(`http://127.0.0.1:${PORT}/api/v1/stores`);
        const r = await json(
          `${PROMETHEUS}/api/v1/query?query=${encodeURIComponent(ratioExpr)}`,
        );
        return r.data.result.length ? r : null;
      },
      60_000,
    );
  } catch {
    // Reported by the check below.
  }
  check(
    'healthy 5xx error ratio evaluates to 0',
    ratio.data.result.length === 1 &&
      Number(ratio.data.result[0].value[1]) === 0,
    JSON.stringify(ratio.data.result),
  );

  // Tempo: traces from this run, with the normalized route span.
  const traceql = `{ resource.service.instance.id = "${apiInstance}" && name = "GET /api/v1/stores/:slug" }`;
  const search = await waitFor('route traces in Tempo', async () => {
    const r = await json(
      `${TEMPO}/api/search?q=${encodeURIComponent(traceql)}&limit=50`,
    );
    return r.traces?.length ? r : null;
  });
  check(
    'traces ingested in Tempo (TraceQL by instance and route span)',
    search.traces.length > 0,
    `${search.traces.length} traces`,
  );
  const sample = await json(`${TEMPO}/api/traces/${search.traces[0].traceID}`);
  const spanNames = JSON.stringify(sample).match(/"name":"[^"]+"/g) ?? [];
  check(
    'route-normalized span present, raw path absent',
    spanNames.some((n) => n.includes('/api/v1/stores/:slug')) &&
      !JSON.stringify(sample).includes(`missing-${runId}`),
  );

  // Loki: logs from this run carry trace_id, which resolves in Tempo.
  const now = Date.now();
  const logs = await waitFor('logs in Loki', async () => {
    const params = new URLSearchParams({
      query: `{service_name="orderflow-api", service_instance_id="${apiInstance}"} | trace_id != ""`,
      start: String((now - 10 * 60_000) * 1e6),
      end: String((now + 60_000) * 1e6),
      limit: '50',
    });
    const r = await json(`${LOKI}/loki/api/v1/query_range?${params}`);
    return r.data.result.length ? r : null;
  });
  const stream = logs.data.result[0];
  check(
    'raw request paths absent from exported logs',
    !JSON.stringify(logs.data.result).includes(`missing-${runId}`),
  );
  const traceId = stream.stream.trace_id ?? stream.values[0]?.[2]?.trace_id;
  check(
    'logs ingested in Loki with trace_id',
    Boolean(traceId),
    traceId ?? 'missing',
  );
  if (traceId) {
    const trace = await waitFor('log trace in Tempo', async () => {
      const response = await fetch(`${TEMPO}/api/traces/${traceId}`, {
        headers: { accept: 'application/json' },
      });
      return response.ok ? response.json() : null;
    });
    check(
      'log -> trace correlation resolves in Tempo',
      Boolean(trace?.batches?.length ?? trace?.resourceSpans?.length),
    );
  }

  // Grafana: provisioning.
  const dashboards = await json(`${GRAFANA}/api/search?tag=orderflow`);
  check(
    'six dashboards provisioned',
    dashboards.length === 6,
    dashboards.map((d) => d.uid).join(', '),
  );
  const rules = await json(`${GRAFANA}/api/v1/provisioning/alert-rules`);
  check(
    'alert rules provisioned',
    rules.length === 14,
    `${rules.length} rules`,
  );
  const ruleState = await waitFor(
    'alert rule evaluation',
    async () => {
      const r = await json(`${GRAFANA}/api/prometheus/grafana/api/v1/rules`);
      const all = r.data.groups.flatMap((g) => g.rules);
      return all.length &&
        all.every(
          (x) => x.lastEvaluation && !x.lastEvaluation.startsWith('0001'),
        )
        ? all
        : null;
    },
    120_000,
  );
  const broken = ruleState.filter((x) => x.health === 'error');
  check(
    'alert rules evaluate without errors',
    broken.length === 0,
    broken.map((x) => `${x.name}: ${x.lastError}`).join('; '),
  );
  const tempo = await json(`${GRAFANA}/api/datasources/uid/tempo`);
  const loki = await json(`${GRAFANA}/api/datasources/uid/loki`);
  check(
    'trace -> log navigation configured',
    tempo.jsonData?.tracesToLogsV2?.datasourceUid === 'loki',
  );
  check(
    'log -> trace navigation configured',
    loki.jsonData?.derivedFields?.some((f) => f.datasourceUid === 'tempo'),
  );
} catch (error) {
  check(
    'smoke run',
    false,
    error instanceof Error ? error.message : String(error),
  );
} finally {
  api.kill('SIGTERM');
  worker.kill('SIGTERM');
}

const failed = results.filter((r) => !r.ok);
console.log(
  `\n${results.length - failed.length}/${results.length} checks passed`,
);
process.exitCode = failed.length ? 1 : 0;
