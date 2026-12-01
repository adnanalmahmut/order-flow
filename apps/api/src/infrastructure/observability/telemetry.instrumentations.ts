import type { IncomingMessage } from 'node:http';
import type { Instrumentation } from '@opentelemetry/instrumentation';
import { HttpInstrumentation } from '@opentelemetry/instrumentation-http';
import { IORedisInstrumentation } from '@opentelemetry/instrumentation-ioredis';
import { PgInstrumentation } from '@opentelemetry/instrumentation-pg';
import { RedisInstrumentation } from '@opentelemetry/instrumentation-redis';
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

export function createInstrumentations(role: TelemetryRole): Instrumentation[] {
  return [
    new HttpInstrumentation({
      // Only the API serves HTTP; the worker only makes outbound provider calls.
      disableIncomingRequestInstrumentation: role !== 'api',
      ignoreIncomingRequestHook: (request) =>
        TELEMETRY_IGNORED_HTTP_PATHS.has(requestPath(request)),
      // Outbound calls without a parent are SDK/exporter or library noise.
      requireParentforOutgoingSpans: true,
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
