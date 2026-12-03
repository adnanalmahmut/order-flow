import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { chmod, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { gunzipSync } from 'node:zlib';

const collectorImage =
  'otel/opentelemetry-collector-contrib@sha256:3e18fe04181de50bdd72e23ad4a4d6214b54351e63d496f1c58127cc4541ad7f';
const configs = fileURLToPath(new URL('.', import.meta.url));
const temp = await mkdtemp(join(tmpdir(), 'orderflow-collector-'));
await chmod(temp, 0o755);
const keyPath = join(temp, 'tls.key');
const certPath = join(temp, 'tls.crt');
const { status } = spawnSync(
  'openssl',
  [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost',
    '-keyout', keyPath, '-out', certPath,
  ],
  { stdio: 'ignore' },
);
assert.equal(status, 0, 'create synthetic HTTPS certificate');

const fixtureUsername = 'synthetic-instance';
const fixturePassword = 'synthetic-ingest-token';
const canary = 'syntheticCanary72XP';
for (const [name, content] of Object.entries({
  // Env values contain addresses only. Credentials are read through mounted files.
  grafana_instance_id: fixtureUsername,
  grafana_otlp_token: fixturePassword,
  postgres_monitor_password: 'synthetic-postgres-password',
  app_redis_password: 'synthetic-app-redis-password',
  queue_redis_password: 'synthetic-queue-redis-password',
})) {
  await writeFile(join(temp, name), `${content}\n`, { mode: 0o644 });
}

const expectedAuthorization = `Basic ${Buffer.from(
  `${fixtureUsername}:${fixturePassword}`,
).toString('base64')}`;
const external = new Map();
let authorized = true;
let wireContainsCanary = false;
let probeHealthy = true;
const https = createHttpsServer(
  { key: await readFile(keyPath), cert: await readFile(certPath) },
  async (request, response) => {
    if (request.url === '/api/health/ready') {
      response.statusCode = probeHealthy ? 200 : 503;
      response.end();
      return;
    }
    if (request.headers.authorization !== expectedAuthorization) {
      authorized = false;
      response.writeHead(401).end();
      return;
    }
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    const decoded = request.headers['content-encoding'] === 'gzip'
      ? gunzipSync(body).toString()
      : body.toString();
    wireContainsCanary ||= decoded.includes(canary);
    const requests = external.get(request.url) ?? [];
    requests.push(JSON.parse(decoded));
    external.set(request.url, requests);
    response.writeHead(200, { 'content-type': 'application/json' }).end('{}');
  },
);

const nodeExporter = createHttpServer((request, response) => {
  if (request.url !== '/metrics') {
    response.writeHead(404).end();
    return;
  }
  response.setHeader('content-type', 'text/plain; version=0.0.4');
  response.end([
    '# TYPE node_cpu_seconds_total counter',
    'node_cpu_seconds_total{mode="idle",cpu="0"} 75',
    'node_memory_MemAvailable_bytes 262144',
    'node_memory_MemTotal_bytes 524288',
    'node_filesystem_avail_bytes{device="/dev/sda",mountpoint="/"} 1048576',
    `node_filesystem_avail_bytes{mountpoint="/${canary}"} 1048576`,
    `unapproved_backup_label{password="${canary}"} 1`,
    'orderflow_pgbackrest_backup_age_seconds{repository="1"} 1800',
    'orderflow_logical_backup_last_success_timestamp_seconds 1767225600',
    'orderflow_postgres_wal_archive_pending_segments 0',
    'node_textfile_mtime_seconds{file="/private/orderflow_pgbackrest.prom"} 1767225600',
    '',
  ].join('\n'));
});

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

const [httpsPort, nodePort] = await Promise.all([
  listen(https),
  listen(nodeExporter),
]);
const reserved = createHttpServer();
const ingressPort = await listen(reserved);
await new Promise((resolve) => reserved.close(resolve));
await writeFile(join(temp, 'smoke.yaml'), `
receivers:
  otlp:
    protocols:
      http:
        endpoint: 127.0.0.1:${ingressPort}
  http_check:
    collection_interval: 1s
    targets:
      - endpoint: https://localhost:${httpsPort}/api/health/ready
        tls:
          ca_file: /run/secrets/tls.crt
  prometheus/hosts:
    config:
      global:
        scrape_interval: 1s
        scrape_timeout: 1s
exporters:
  otlp_http/grafana_cloud:
    encoding: json
    tls:
      ca_file: /run/secrets/tls.crt
`, { mode: 0o644 });

const localTarget = `127.0.0.1:${nodePort}`;
const collector = spawn('docker', [
  'run', '--rm', '--network', 'host', '--memory', '192m',
  '-e', `ORDERFLOW_PUBLIC_HOST=localhost:${httpsPort}`,
  '-e', `ORDERFLOW_GRAFANA_OTLP_HOST=localhost:${httpsPort}`,
  '-e', 'ORDERFLOW_MONITOR_POSTGRES_ENDPOINT=127.0.0.1:1',
  '-e', 'ORDERFLOW_MONITOR_POSTGRES_DATABASE=orderflow',
  '-e', `ORDERFLOW_MONITOR_APP_NODE_EXPORTER=${localTarget}`,
  '-e', `ORDERFLOW_MONITOR_DATABASE_NODE_EXPORTER=${localTarget}`,
  '-v', `${configs}:/collector:ro`,
  '-v', `${temp}:/run/secrets:ro`,
  collectorImage,
  '--config=/collector/config.yaml',
  '--config=/collector/grafana-cloud.yaml',
  '--config=/run/secrets/smoke.yaml',
], { stdio: ['ignore', 'ignore', 'inherit'] });
const closed = once(collector, 'exit');

const attr = (key, value) => ({ key, value: { stringValue: value } });
const timestamp = String(BigInt(Date.now()) * 1000000n);
const traceId = '00000000000000000000000000000001';
const spanId = '0000000000000001';
const resource = {
  attributes: [
    attr('service.name', 'orderflow-api'), attr('service.version', '1.2.3'),
    attr('service.instance.id', 'api-1'), attr('deployment.environment.name', 'staging'),
    attr('customer.email', canary),
  ],
};
const scope = { name: canary, attributes: [attr('arbitrary', canary)] };
const histogram = {
  name: 'http.server.request.duration',
  description: canary,
  unit: 's',
  histogram: {
    aggregationTemporality: 2,
    dataPoints: [
      {
        timeUnixNano: timestamp,
        count: '1',
        sum: 0.005,
        explicitBounds: [0.01],
        bucketCounts: ['1', '0'],
        attributes: [
          attr('http.route', '/api/v1/stores/:slug'),
          attr('orderflow.outcome', 'success'),
          attr('db.namespace', 'orderflow'),
          attr('url.path', `/${canary}`),
        ],
      },
      {
        timeUnixNano: timestamp,
        count: '1',
        sum: 0.006,
        explicitBounds: [0.01],
        bucketCounts: ['1', '0'],
        attributes: [
          attr('http.route', `/api/v1/stores/${canary}`),
          attr('orderflow.outcome', canary),
          attr('error.type', canary),
          attr('db.namespace', canary),
        ],
        exemplars: [{ timeUnixNano: timestamp, asDouble: 0.006, filteredAttributes: [attr('cookie', canary)] }],
      },
    ],
  },
};

const payloads = {
  traces: {
    resourceSpans: [{ resource, scopeSpans: [{ scope, spans: [{
      traceId, spanId,
      name: `GET /api/v1/stores/${canary}`,
      kind: 2,
      traceState: `vendor=${canary}`,
      startTimeUnixNano: timestamp,
      endTimeUnixNano: timestamp,
      attributes: [attr('http.route', `/api/v1/stores/${canary}`), attr('http.request.header.authorization', canary)],
      status: { code: 2, message: canary },
      events: [{ name: canary, timeUnixNano: timestamp, attributes: [attr('exception.message', canary)] }],
      links: [{ traceId, spanId, traceState: `vendor=${canary}`, attributes: [attr('cookie', canary)] }],
    }] }] }],
  },
  logs: {
    resourceLogs: [{ resource, scopeLogs: [{ scope, logRecords: [{
      traceId, spanId, timeUnixNano: timestamp, severityNumber: 17, severityText: canary,
      body: { stringValue: canary },
      attributes: [attr('requestId', canary), attr('http.response.status_code', canary)],
    }] }] }],
  },
  metrics: {
    resourceMetrics: [{
      resource, scopeMetrics: [{ scope, metrics: [
        histogram,
        { name: `unexpected.${canary}`, gauge: histogram.histogram },
      ] }],
    }],
  },
};

async function until(check, description) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (collector.exitCode !== null) throw new Error('collector exited during smoke test');
    if (await check()) return;
    await sleep(200);
  }
  throw new Error(description);
}

function exportedMetrics() {
  return (external.get('/otlp/v1/metrics') ?? []).flatMap((payload) =>
    payload.resourceMetrics.flatMap((resourceMetrics) =>
      resourceMetrics.scopeMetrics.flatMap((scopeMetrics) => scopeMetrics.metrics),
    ),
  );
}

try {
  for (const [signal, payload] of Object.entries(payloads)) {
    await until(async () => {
      const response = await fetch(`http://127.0.0.1:${ingressPort}/v1/${signal}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(2000),
      }).catch(() => undefined);
      if (!response) return false;
      if (!response.ok) {
        const message = (await response.json()).message ?? '';
        const detail = String(message).replaceAll(canary, '[canary]');
        assert.fail(`Collector rejected ${signal} (${response.status}): ${detail}`);
      }
      return true;
    }, `Collector ingest unavailable for ${signal}`);
  }
  await until(
    () => external.has('/otlp/v1/traces') && external.has('/otlp/v1/logs') &&
      ['http.server.request.duration', 'node_cpu_seconds_total',
        'orderflow_pgbackrest_backup_age_seconds',
        'orderflow_logical_backup_last_success_timestamp_seconds',
        'orderflow_postgres_wal_archive_pending_segments', 'httpcheck.status',
      ].every((name) => exportedMetrics().some((metric) => metric.name === name)),
    'expected application and infrastructure OTLP exports did not arrive',
  );

  const spans = external.get('/otlp/v1/traces').flatMap((payload) =>
    payload.resourceSpans.flatMap((item) => item.scopeSpans.flatMap((item) => item.spans)),
  );
  assert.ok(spans.some((span) => span.name === 'http.request' && span.spanId === spanId));
  const series = exportedMetrics().find((metric) => metric.name === histogram.name);
  assert.deepEqual(
    series.histogram.dataPoints.map((point) => point.attributes.find((item) =>
      item.key === 'http.route').value.stringValue),
    ['/api/v1/stores/:slug', '(unrouted)'],
  );
  assert.ok(series.histogram.dataPoints[0].attributes.some(({ key, value }) =>
    key === 'orderflow.outcome' && value.stringValue === 'success'));
  assert.ok(series.histogram.dataPoints[0].attributes.some(({ key, value }) =>
    key === 'db.namespace' && value.stringValue === 'orderflow'));
  const logs = external.get('/otlp/v1/logs').flatMap((payload) =>
    payload.resourceLogs.flatMap((item) => item.scopeLogs.flatMap((item) => item.logRecords)),
  );
  assert.ok(logs.some((log) => log.body.stringValue === 'OrderFlow application event' &&
    log.spanId === spanId && log.severityNumber === 17));
  probeHealthy = false;
  await until(() => exportedMetrics().some((metric) =>
    metric.name === 'httpcheck.status' && metric.sum.dataPoints.some((point) =>
      point.attributes.some((attribute) =>
        attribute.key === 'http.status_class' && attribute.value.stringValue === '2xx',
      ) && point.asInt === '0',
    ),
  ), 'failed HTTPS probe was not visible in exported metrics');
  assert.ok(authorized, 'file-backed auth was accepted by the local TLS endpoint');
  assert.equal(wireContainsCanary, false, 'synthetic markers reached the OTLP destination');
  console.log('Collector HTTPS export, file-backed auth, signal filtering, and infrastructure metrics passed');
} finally {
  collector.kill('SIGTERM');
  await closed;
  https.close();
  nodeExporter.close();
}
