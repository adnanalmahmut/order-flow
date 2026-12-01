import {
  type Context,
  context,
  INVALID_SPAN_CONTEXT,
  propagation,
  type Span as OtelSpan,
  SpanKind as OtelSpanKind,
  trace,
} from '@opentelemetry/api';
import type {
  ContextManager,
  Span as BullSpan,
  SpanOptions,
  Telemetry,
  Tracer,
} from 'bullmq';
import { getTracer } from '../observability/telemetry.tracing.js';
import { getTelemetryRuntime } from '../observability/telemetry.bootstrap.js';
import { describeError } from '../observability/telemetry.sanitizer.js';

/**
 * BullMQ wraps long blocking polls (`getNextJob`), lock renewals and stall
 * scans in spans. They carry no request causality and would keep spans open
 * while waiting for work, so they are dropped. Job creation, processing,
 * completion, failure, retry and delay transitions remain traced.
 */
const SUPPRESSED_OPERATIONS: ReadonlySet<string> = new Set([
  'getNextJob',
  'extendLocks',
  'startStalledCheckTimer',
  'moveStalledJobsToWait',
  'rateLimit',
  'pause',
  'resume',
  'close',
  'trimEvents',
  'updateJobProgress',
]);

const MAX_METADATA_LENGTH = 1_024;

const BULL_TO_OTEL_KIND: Record<number, OtelSpanKind> = {
  0: OtelSpanKind.INTERNAL,
  1: OtelSpanKind.SERVER,
  2: OtelSpanKind.CLIENT,
  3: OtelSpanKind.PRODUCER,
  4: OtelSpanKind.CONSUMER,
};

class QueueSpan implements BullSpan<Context> {
  constructor(private readonly span: OtelSpan) {}

  setSpanOnContext(ctx: Context): Context {
    return trace.setSpan(ctx, this.span);
  }

  setAttribute(key: string, value: Parameters<BullSpan['setAttribute']>[1]) {
    this.span.setAttribute(key, value);
  }

  setAttributes(attributes: Parameters<BullSpan['setAttributes']>[0]) {
    this.span.setAttributes(attributes);
  }

  addEvent(name: string, attributes?: Parameters<BullSpan['addEvent']>[1]) {
    this.span.addEvent(name, attributes);
  }

  recordException(exception: unknown): void {
    const { type, message } = describeError(exception);
    this.span.setAttribute('error.type', type);
    this.span.addEvent('exception', {
      'exception.type': type,
      'exception.message': message,
    });
  }

  end(): void {
    this.span.end();
  }
}

class QueueTracer implements Tracer<Context> {
  startSpan(name: string, options?: SpanOptions, ctx?: Context): BullSpan {
    const operation = name.split(' ', 1)[0] ?? name;
    if (SUPPRESSED_OPERATIONS.has(operation)) {
      return new QueueSpan(trace.wrapSpanContext(INVALID_SPAN_CONTEXT));
    }
    const span = getTracer().startSpan(
      name,
      {
        kind: BULL_TO_OTEL_KIND[options?.kind ?? 0] ?? OtelSpanKind.INTERNAL,
        attributes: { 'messaging.system': 'bullmq' },
      },
      ctx ?? context.active(),
    );
    return new QueueSpan(span);
  }
}

/**
 * Serializes context into BullMQ job options (`opts.telemetry.metadata`),
 * outside the strictly validated job payload and without affecting job IDs.
 */
export class QueueContextManager implements ContextManager<Context> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- mirrors BullMQ's ContextManager signature
  with<A extends (...args: any[]) => any>(ctx: Context, fn: A): ReturnType<A> {
    return context.with(ctx, () => fn() as ReturnType<A>);
  }

  active(): Context {
    return context.active();
  }

  getMetadata(ctx: Context): string {
    const carrier: Record<string, string> = {};
    propagation.inject(ctx, carrier);
    return JSON.stringify(carrier);
  }

  /**
   * Missing, oversized or malformed metadata (old jobs, foreign producers)
   * is a telemetry condition: processing continues with a fresh context.
   */
  fromMetadata(activeContext: Context, metadata: string): Context {
    if (typeof metadata !== 'string' || metadata.length > MAX_METADATA_LENGTH) {
      return activeContext;
    }
    try {
      const parsed: unknown = JSON.parse(metadata);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return activeContext;
      }
      const carrier: Record<string, string> = {};
      for (const key of ['traceparent', 'tracestate']) {
        const value = (parsed as Record<string, unknown>)[key];
        if (typeof value === 'string') carrier[key] = value;
      }
      return propagation.extract(activeContext, carrier);
    } catch {
      return activeContext;
    }
  }
}

/** BullMQ telemetry adapter, or undefined when telemetry is disabled. */
export function createQueueTelemetry(): Telemetry<Context> | undefined {
  if (!getTelemetryRuntime().enabled) {
    return undefined;
  }
  return {
    tracer: new QueueTracer(),
    contextManager: new QueueContextManager(),
  };
}
