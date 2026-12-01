import type { IncomingMessage } from 'node:http';
import type { Instrumentation } from '@opentelemetry/instrumentation';
import { HttpInstrumentation } from '@opentelemetry/instrumentation-http';
import {
  TELEMETRY_IGNORED_HTTP_PATHS,
  type TelemetryRole,
} from './telemetry.constants.js';

/**
 * CommonJS packages loaded through `require` immediately after the
 * instrumentations are enabled (see `preloadInstrumentedModules`).
 */
export const INSTRUMENTED_MODULES: readonly string[] = ['http', 'https'];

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
  ];
}
