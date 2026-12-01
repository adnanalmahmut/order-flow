import {
  context,
  isSpanContextValid,
  trace,
  TraceFlags,
} from '@opentelemetry/api';

export interface ActiveTraceFields {
  trace_id: string;
  span_id: string;
  trace_flags: '00' | '01';
}

/**
 * Trace identifiers of the span active in the current async execution context.
 * Resolved per call (never cached) so concurrent requests and jobs cannot see
 * each other's context; returns an empty object when telemetry is disabled.
 */
export function getActiveTraceFields():
  ActiveTraceFields | Record<string, never> {
  const spanContext = trace.getSpanContext(context.active());
  if (!spanContext || !isSpanContextValid(spanContext)) {
    return {};
  }
  return {
    trace_id: spanContext.traceId,
    span_id: spanContext.spanId,
    trace_flags:
      (spanContext.traceFlags & TraceFlags.SAMPLED) === TraceFlags.SAMPLED
        ? '01'
        : '00',
  };
}
