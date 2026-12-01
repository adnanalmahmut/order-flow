import type { IncomingMessage } from 'node:http';
import type { Instrumentation } from '@opentelemetry/instrumentation';
import { HttpInstrumentation } from '@opentelemetry/instrumentation-http';
import { IORedisInstrumentation } from '@opentelemetry/instrumentation-ioredis';
import { PgInstrumentation } from '@opentelemetry/instrumentation-pg';
import { RedisInstrumentation } from '@opentelemetry/instrumentation-redis';
import { RuntimeNodeInstrumentation } from '@opentelemetry/instrumentation-runtime-node';
import { UndiciInstrumentation } from '@opentelemetry/instrumentation-undici';
import {
  TELEMETRY_IGNORED_HTTP_PATHS,
  type TelemetryRole,
} from './telemetry.constants.js';

/**
 * CommonJS packages loaded through `require` immediately after the
 * instrumentations are enabled (see `preloadInstrumentedModules`). `pg-pool`
 * and `@redis/client` are loaded transitively by `pg` and `redis`.
 */
export const INSTRUMENTED_MODULES: readonly string[] = [
  'http',
  'https',
  'pg',
  'ioredis',
  'redis',
];

/** Command name only: Redis arguments carry keys and application data. */
const commandNameOnly = (command: string) => command;

function requestPath(request: IncomingMessage): string {
  const url = request.url ?? '';
  const queryIndex = url.indexOf('?');
  return queryIndex === -1 ? url : url.slice(0, queryIndex);
}

/**
 * node-redis 6 ships native OpenTelemetry metrics (command duration as
 * `db.client.operation.duration{db.system.name=redis}`, connection counts,
 * `redis.client.errors`). Enabled once, after the meter provider exists and
 * before any application Redis client is created.
 */
export function enableRedisClientMetrics(
  load: (moduleName: string) => unknown,
): void {
  const { OpenTelemetry } = load('redis') as {
    OpenTelemetry?: { init(config: unknown): void };
  };
  OpenTelemetry?.init({
    metrics: {
      enabled: true,
      enabledMetricGroups: ['command', 'connection-basic', 'resiliency'],
      customAttributes: { 'orderflow.redis.role': 'application' },
    },
  });
}

export interface InstrumentationOptions {
  /** OTLP endpoint; the exporter's own requests are never measured. */
  exporterEndpoint?: string;
}

function isExporterRequest(
  request: {
    host?: string | null;
    hostname?: string | null;
    port?: number | string | null;
  },
  endpoint: URL | null,
): boolean {
  if (!endpoint) return false;
  const host = (request.hostname ?? request.host ?? '').split(':')[0];
  const port = String(
    request.port ?? (endpoint.protocol === 'https:' ? 443 : 80),
  );
  const endpointPort =
    endpoint.port || (endpoint.protocol === 'https:' ? '443' : '80');
  return host === endpoint.hostname && port === endpointPort;
}

export function createInstrumentations(
  role: TelemetryRole,
  options: InstrumentationOptions = {},
): Instrumentation[] {
  let endpoint: URL | null = null;
  try {
    endpoint = options.exporterEndpoint
      ? new URL(options.exporterEndpoint)
      : null;
  } catch {
    endpoint = null;
  }
  return [
    // Event loop delay/utilization, heap and GC duration (v8js.gc.duration).
    new RuntimeNodeInstrumentation({ monitoringPrecision: 10 }),
    new HttpInstrumentation({
      // Only the API serves HTTP; the worker only makes outbound provider calls.
      disableIncomingRequestInstrumentation: role !== 'api',
      ignoreIncomingRequestHook: (request) =>
        TELEMETRY_IGNORED_HTTP_PATHS.has(requestPath(request)),
      // Outbound calls without a parent are SDK/exporter or library noise.
      requireParentforOutgoingSpans: true,
      ignoreOutgoingRequestHook: (request) =>
        isExporterRequest(
          request as Parameters<typeof isExporterRequest>[0],
          endpoint,
        ),
      headersToSpanAttributes: {},
      redactedQueryParams: [],
    }),
    new UndiciInstrumentation({
      requireParentforSpans: true,
      headersToSpanAttributes: {},
    }),
    new PgInstrumentation({
      // Pool keep-alive and background probes stay untraced unless they run
      // inside an application span (request, job, repair or scheduler pass).
      requireParentSpan: true,
      enhancedDatabaseReporting: false,
      addSqlCommenterCommentToQueries: false,
    }),
    // BullMQ transport. Blocking polls run outside application spans and are
    // therefore not traced; enqueue/process commands are.
    new IORedisInstrumentation({
      requireParentSpan: true,
      dbStatementSerializer: commandNameOnly,
      requestHook: (span) => {
        span.setAttribute('orderflow.redis.role', 'queue');
      },
    }),
    // Application Redis: sessions, authentication and rate limiting.
    new RedisInstrumentation({
      requireParentSpan: true,
      dbStatementSerializer: commandNameOnly,
      responseHook: (span) => {
        span.setAttribute('orderflow.redis.role', 'application');
      },
    }),
  ];
}
