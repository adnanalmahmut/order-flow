import { accessSync } from 'node:fs';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  getFreePort,
  MAIN_DIST,
  type ManagedChild,
  parseJsonLines,
  spawnManagedNode,
  stopManagedChild,
  waitForHttpReady,
  waitUntil,
  WORKER_DIST,
} from '../support/managed-process.js';
import { OtlpTestReceiver } from '../support/otlp-receiver.js';

const SENSITIVE_MARKER = 'telemetry-sensitive-marker-7f3a';
const SENSITIVE_EMAIL = 'telemetry.customer@example.com';

function runtimeEnv(extra: Record<string, string>): Record<string, string> {
  return {
    NODE_ENV: 'development',
    LOG_LEVEL: 'info',
    LOG_PRETTY: 'false',
    DATABASE_URL: process.env.DATABASE_URL!,
    REDIS_URL: process.env.REDIS_URL!,
    QUEUE_REDIS_URL: '',
    WORKER_CONSUMERS_ENABLED: 'false',
    WORKER_SHUTDOWN_TIMEOUT_MS: '5000',
    PAYMENTS_PROVIDER: 'disabled',
    MAIL_TRANSPORT: 'local',
    MAIL_FROM: 'no-reply@example.test',
    MAIL_DIRECTORY: 'var/mail-telemetry-test',
    TRUSTED_ORIGINS: 'http://localhost:3000',
    BETTER_AUTH_URL: 'http://localhost:4000',
    ...extra,
  };
}

function telemetryEnv(endpoint: string): Record<string, string> {
  return {
    OTEL_SDK_DISABLED: 'false',
    OTEL_EXPORTER_OTLP_ENDPOINT: endpoint,
    OTEL_EXPORTER_OTLP_PROTOCOL: 'http/json',
    OTEL_EXPORTER_OTLP_TIMEOUT: '1000',
    OTEL_TRACES_SAMPLER: 'parentbased_always_on',
    OTEL_BSP_SCHEDULE_DELAY: '100',
    OTEL_METRIC_EXPORT_INTERVAL: '1000',
  };
}

describe('telemetry in compiled runtimes', () => {
  const receiver = new OtlpTestReceiver();
  let endpoint: string;
  const children: ManagedChild[] = [];

  async function startApi(env: Record<string, string>) {
    const port = await getFreePort();
    const child = spawnManagedNode(
      'api',
      MAIN_DIST,
      runtimeEnv({ PORT: String(port), ...env }),
    );
    children.push(child);
    const baseUrl = `http://127.0.0.1:${port}`;
    await waitForHttpReady(child, baseUrl);
    return { child, baseUrl };
  }

  beforeAll(async () => {
    for (const artifact of [MAIN_DIST, WORKER_DIST]) {
      try {
        accessSync(artifact);
      } catch {
        throw new Error(`Missing ${artifact}; run "pnpm build" first.`);
      }
    }
    endpoint = await receiver.start();
  });

  afterEach(async () => {
    await Promise.all(children.splice(0).map((c) => stopManagedChild(c)));
    receiver.clear();
  });

  afterAll(async () => {
    await receiver.stop();
  });

  it('exports correlated traces and logs without leaking context between concurrent requests', async () => {
    const { child, baseUrl } = await startApi(telemetryEnv(endpoint));

    const requestIds = Array.from(
      { length: 12 },
      (_, i) => `concurrent-req-${i}`,
    );
    await Promise.all(
      requestIds.map((requestId) =>
        fetch(
          `${baseUrl}/api/v1/problems?email=${SENSITIVE_EMAIL}&token=${SENSITIVE_MARKER}`,
          {
            headers: {
              'x-request-id': requestId,
              cookie: `session=${SENSITIVE_MARKER}`,
              authorization: `Bearer ${SENSITIVE_MARKER}`,
            },
          },
        ),
      ),
    );

    await waitUntil(
      () =>
        requestIds.every((rid) =>
          receiver.logs.some((log) => log.attributes.requestId === rid),
        ) &&
        receiver.spans.filter((s) => s.kind === 2).length >= requestIds.length,
      15_000,
      'exported request logs and server spans',
    );

    const stdout = parseJsonLines(child.stdout).filter(
      (line) => line.msg === 'request completed',
    );
    const serverSpans = new Map(
      receiver.spans.filter((s) => s.kind === 2).map((s) => [s.spanId, s]),
    );

    for (const requestId of requestIds) {
      const line = stdout.find((l) => l.requestId === requestId);
      expect(line, requestId).toBeDefined();
      expect(line!.trace_id).toMatch(/^[0-9a-f]{32}$/);
      const span = serverSpans.get(line!.span_id as string);
      expect(span, `server span for ${requestId}`).toBeDefined();
      expect(span!.traceId).toBe(line!.trace_id);

      const exportedLog = receiver.logs.find(
        (log) => log.attributes.requestId === requestId,
      );
      expect(exportedLog!.traceId).toBe(line!.trace_id);
      expect(exportedLog!.spanId).toBe(line!.span_id);
    }
    // Every concurrent request has its own trace.
    expect(new Set(stdout.map((l) => l.trace_id)).size).toBe(requestIds.length);

    const resource = receiver.spans[0]!.resource;
    expect(resource).toMatchObject({
      'service.name': 'orderflow-api',
      'service.namespace': 'orderflow',
      'deployment.environment.name': 'development',
    });
    expect(resource['service.version']).toMatch(/^\d+\.\d+\.\d+/);
    expect(resource['service.instance.id']).toBeTruthy();

    // Health probes are excluded from traces.
    await fetch(`${baseUrl}/api/health/ready`);
    await new Promise((r) => setTimeout(r, 500));
    expect(receiver.spans.some((s) => s.name.includes('/api/health'))).toBe(
      false,
    );

    const exported = receiver.rawBodies.join('\n');
    expect(exported).not.toContain(SENSITIVE_MARKER);
    expect(exported).not.toContain(SENSITIVE_EMAIL);
  });

  it('traces PostgreSQL and Redis under normalized route spans in the production build', async () => {
    const { baseUrl } = await startApi(telemetryEnv(endpoint));
    const response = await fetch(
      `${baseUrl}/api/v1/stores/missing-store?token=${SENSITIVE_MARKER}`,
    );
    expect(response.status).toBe(404);

    await waitUntil(
      () => receiver.spans.some((s) => s.name === 'GET /api/v1/stores/:slug'),
      15_000,
      'route span',
    );
    const server = receiver.spans.find(
      (s) => s.name === 'GET /api/v1/stores/:slug',
    )!;
    expect(server.attributes['http.route']).toBe('/api/v1/stores/:slug');
    expect(server.attributes['orderflow.http.failure_class']).toBe('business');
    // Expected business rejections do not mark the server span as an error.
    expect(server.status.code ?? 0).not.toBe(2);

    await waitUntil(
      () =>
        receiver.spans.some(
          (s) =>
            s.traceId === server.traceId &&
            s.attributes['db.system.name'] === 'postgresql',
        ),
      10_000,
      'pg spans in request trace',
    );
    const dbSpans = receiver.spans.filter(
      (s) =>
        s.traceId === server.traceId &&
        s.attributes['db.system.name'] === 'postgresql',
    );
    for (const span of dbSpans) {
      expect(span.attributes['db.query.text']).toBeUndefined();
      expect(span.attributes['db.statement']).toBeUndefined();
    }
    expect(
      dbSpans.some((s) =>
        String(s.attributes['db.query.summary']).startsWith('SELECT'),
      ),
    ).toBe(true);
    expect(receiver.rawBodies.join('\n')).not.toContain(SENSITIVE_MARKER);
  });

  it('exports no user-controlled text from encoded paths, database errors or unrouted requests', async () => {
    const { baseUrl } = await startApi(telemetryEnv(endpoint));
    // Opaque marker: matches no secret pattern, so only structural policy stops it.
    const marker = 'zqOpaqueMarker7Kd9';
    const requests = [
      // NUL in a path parameter: PostgreSQL rejects it, producing a driver error.
      { path: `/api/v1/stores/${marker}%00x`, status: 500 },
      // Encoded separators and an embedded "email" in a matched route.
      { path: `/api/v1/stores/%2F${marker}%40mail.test`, status: 404 },
      // Validation failure carrying the marker in the query string.
      { path: `/api/v1/stores?cursor=${marker}`, status: 400 },
      // No route at all.
      { path: `/api/v1/${marker}/%2e%2e/unknown`, status: 404 },
    ];
    for (const { path, status } of requests) {
      const response = await fetch(`${baseUrl}${path}`, {
        headers: { 'x-forwarded-for': marker, 'user-agent': marker },
      });
      expect(response.status, path).toBe(status);
    }

    await waitUntil(
      () =>
        receiver.spans.filter((s) => s.kind === 2).length >= requests.length &&
        receiver.spans.some(
          (s) =>
            s.attributes['db.system.name'] === 'postgresql' &&
            s.status.code === 2,
        ) &&
        receiver.logs.filter((l) => l.body.startsWith('request ')).length >=
          requests.length,
      20_000,
      'request spans, failed pg span and request logs',
    ).catch((error: unknown) => {
      throw new Error(
        `${String(error)} spans=${JSON.stringify(receiver.spans.map((x) => [x.name, x.kind, x.status, x.attributes['db.system.name']]))} logs=${JSON.stringify(receiver.logs.map((l) => l.body))}`,
      );
    });

    const exported = receiver.rawBodies.join('\n');
    expect(exported).not.toContain(marker);
    expect(exported).not.toContain('%2F');
    expect(exported).not.toContain('invalid byte sequence');

    const routes = receiver.spans
      .filter((s) => s.kind === 2)
      .map((s) => s.attributes['http.route']);
    expect(routes).toContain('/api/v1/stores/:slug');
    expect(routes).toContain('/api/v1/stores');
    expect(routes).toContain('(unrouted)');
    const logRoutes = receiver.logs
      .filter((l) => l.body.startsWith('request '))
      .map((l) => l.attributes['http.route']);
    expect(logRoutes).toContain('(unrouted)');
    for (const log of receiver.logs) {
      expect(Object.keys(log.attributes)).not.toContain('req.url');
    }

    const failedDb = receiver.spans.find(
      (s) =>
        s.attributes['db.system.name'] === 'postgresql' && s.status.code === 2,
    )!;
    expect(failedDb.status.message ?? '').toBe('');
    for (const event of failedDb.events) {
      expect(Object.keys(event.attributes)).not.toContain('exception.message');
    }

    // Metric label values come only from route templates and bounded classes.
    const routeLabels = new Set(
      receiver.metrics
        .filter((m) => m.name === 'http.server.request.duration')
        .map((m) => m.attributes['http.route']),
    );
    for (const label of routeLabels) {
      expect([
        '/api/v1/stores/:slug',
        '/api/v1/stores',
        '(unrouted)',
        undefined,
      ]).toContain(label);
    }
  });

  it('keeps API and worker telemetry independently identifiable', async () => {
    const api = await startApi(telemetryEnv(endpoint));
    const worker = spawnManagedNode(
      'worker',
      WORKER_DIST,
      runtimeEnv(telemetryEnv(endpoint)),
    );
    children.push(worker);
    await waitUntil(
      () => worker.stdout.some((l) => l.includes('worker_runtime_started')),
      20_000,
      'worker start',
    );
    await fetch(`${api.baseUrl}/api/v1/problems`);
    await waitUntil(
      () => {
        const names = new Set(
          receiver.logs.map((l) => l.resource['service.name']),
        );
        return names.has('orderflow-api') && names.has('orderflow-worker');
      },
      15_000,
      'logs from both runtimes',
    );
    const instances = new Map<unknown, unknown>();
    for (const log of receiver.logs) {
      instances.set(
        log.resource['service.name'],
        log.resource['service.instance.id'],
      );
    }
    expect(instances.get('orderflow-api')).not.toBe(
      instances.get('orderflow-worker'),
    );
    const workerLine = parseJsonLines(worker.stdout).find(
      (l) => l.event === 'worker_runtime_started',
    );
    expect(workerLine?.service).toBe('orderflow-worker');

    expect((await stopManagedChild(worker))?.clean).toBe(true);
    // Shutdown logs are produced while draining and still flushed before exit.
    expect(
      receiver.logs.some(
        (log) =>
          log.resource['service.name'] === 'orderflow-worker' &&
          log.attributes.event === 'worker_runtime_stopping',
      ),
    ).toBe(true);
  });

  it('keeps two API and two worker instances isolated while backlog observations agree', async () => {
    const env = {
      ...telemetryEnv(endpoint),
      WORKER_CONSUMERS_ENABLED: 'false',
      ORDERFLOW_BACKLOG_OBSERVATION_INTERVAL_MS: '5000',
    };
    const apis = await Promise.all([startApi(env), startApi(env)]);
    const workers = [0, 1].map((i) => {
      const worker = spawnManagedNode(
        `worker-${i}`,
        WORKER_DIST,
        runtimeEnv(env),
      );
      children.push(worker);
      return worker;
    });
    await Promise.all(apis.map((a) => fetch(`${a.baseUrl}/api/v1/problems`)));

    const eligibleByInstance = () => {
      const latest = new Map<string, number>();
      for (const point of receiver.metrics.filter(
        (m) => m.name === 'orderflow.outbox.eligible',
      )) {
        latest.set(String(point.resource['service.instance.id']), point.value);
      }
      return latest;
    };
    // Logs, spans and metrics export on separate timers: wait for the same
    // evidence the assertions below inspect, not only for metrics.
    const reportingInstances = () =>
      new Set(
        [...receiver.logs, ...receiver.spans].map(
          (r) =>
            `${r.resource['service.name']}/${r.resource['service.instance.id']}`,
        ),
      );
    const countOf = (prefix: string) =>
      [...reportingInstances()].filter((i) => i.startsWith(prefix)).length;
    await waitUntil(
      () =>
        eligibleByInstance().size >= 2 &&
        countOf('orderflow-api/') >= 2 &&
        countOf('orderflow-worker/') >= 2,
      30_000,
      'telemetry from all four instances',
    );

    const instances = reportingInstances();
    expect(
      [...instances].filter((i) => i.startsWith('orderflow-api/')),
    ).toHaveLength(2);
    expect(
      [...instances].filter((i) => i.startsWith('orderflow-worker/')),
    ).toHaveLength(2);

    // Both workers report the same global value; aggregation must use max(),
    // so the backlog is never doubled.
    const values = [...eligibleByInstance().values()];
    expect(new Set(values).size).toBe(1);
    expect(Math.max(...values)).toBe(values[0]);
    for (const worker of workers) {
      expect((await stopManagedChild(worker))?.clean).toBe(true);
    }
  });

  it('preserves existing behavior when telemetry is disabled', async () => {
    const { child, baseUrl } = await startApi({
      OTEL_SDK_DISABLED: 'true',
      OTEL_EXPORTER_OTLP_ENDPOINT: endpoint,
    });
    const response = await fetch(`${baseUrl}/api/v1/problems`, {
      headers: { 'x-request-id': 'disabled-req' },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('x-request-id')).toBe('disabled-req');
    await new Promise((r) => setTimeout(r, 1_500));

    expect(receiver.requestCount).toBe(0);
    const line = parseJsonLines(child.stdout).find(
      (l) => l.requestId === 'disabled-req',
    );
    expect(line).toBeDefined();
    expect(line!.trace_id).toBeUndefined();
    expect(line!.service).toBe('order-flow-api');
  });

  it('starts, serves and shuts down cleanly while the collector is unavailable', async () => {
    const unreachable = `http://127.0.0.1:${await getFreePort()}`;
    const { child, baseUrl } = await startApi(telemetryEnv(unreachable));
    const worker = spawnManagedNode(
      'worker-outage',
      WORKER_DIST,
      runtimeEnv(telemetryEnv(unreachable)),
    );
    children.push(worker);
    await waitUntil(
      () => worker.stdout.some((l) => l.includes('worker_runtime_started')),
      20_000,
      'worker start during collector outage',
    );

    for (let i = 0; i < 20; i++) {
      expect((await fetch(`${baseUrl}/api/v1/problems`)).status).toBe(200);
    }
    expect((await fetch(`${baseUrl}/api/health/ready`)).status).toBe(200);
    await new Promise((r) => setTimeout(r, 2_500));

    const diagnostics = parseJsonLines(child.stderr).filter(
      (l) => l.event === 'telemetry_diagnostic',
    );
    expect(diagnostics.length).toBeGreaterThan(0);
    // Rate limited: at most one line per category per window.
    const categories = diagnostics.map((d) => d.category);
    expect(new Set(categories).size).toBe(categories.length);

    const started = Date.now();
    expect((await stopManagedChild(worker))?.clean).toBe(true);
    expect(Date.now() - started).toBeLessThan(8_000);
  });
});
