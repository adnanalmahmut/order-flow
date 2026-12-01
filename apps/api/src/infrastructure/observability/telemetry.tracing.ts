import {
  type Attributes,
  type Context,
  context,
  type Link,
  propagation,
  ROOT_CONTEXT,
  type Span,
  SpanKind,
  SpanStatusCode,
  trace,
} from '@opentelemetry/api';
import { getRPCMetadata, RPCType } from '@opentelemetry/core';
import { TELEMETRY_SCOPE_NAME } from './telemetry.constants.js';
import { classifyError, UNROUTED } from './telemetry.sanitizer.js';

/**
 * Stable span names for application orchestration boundaries. Names never
 * contain identifiers; correlate with `orderflow.*` attributes instead.
 */
export const SPAN = {
  checkoutCreate: 'checkout.create',
  checkoutCancel: 'checkout.cancel',
  checkoutConfirm: 'checkout.confirm',
  checkoutExpire: 'checkout.expire',
  inventoryReserve: 'inventory.reserve',
  inventoryRelease: 'inventory.release',
  inventoryConsume: 'inventory.consume',
  paymentCreate: 'payment.create',
  paymentApply: 'payment.apply',
  paymentReconcile: 'payment.reconcile',
  paymentWebhook: 'payment.webhook.process',
  paymentEventProcess: 'payment.event.process',
  paymentOperationExecute: 'payment.operation.execute',
  paymentGatewayExecute: 'payment.gateway.execute',
  refundRequest: 'refund.request',
  refundExecute: 'refund.execute',
  refundReconcile: 'refund.reconcile',
  outboxRelay: 'outbox.relay',
  outboxDispatch: 'outbox.dispatch',
  outboxReplay: 'outbox.replay',
  inboxProcess: 'inbox.process',
  workerRepair: 'worker.repair',
  workerSchedule: 'worker.schedule',
  queueJobStalled: 'queue.job.stalled',
  dbTransaction: 'db.transaction',
} as const;

export type SpanName = (typeof SPAN)[keyof typeof SPAN];

export function getTracer() {
  return trace.getTracer(TELEMETRY_SCOPE_NAME);
}

export interface WithSpanOptions {
  attributes?: Attributes;
  kind?: SpanKind;
  links?: Link[];
  /** Explicit parent; `ROOT_CONTEXT` starts a new trace. */
  parent?: Context;
}

/**
 * Runs `work` inside a span. Errors are recorded with a sanitized
 * classification and rethrown unchanged, so business behavior is identical
 * whether telemetry is enabled or not.
 */
export async function withSpan<T>(
  name: SpanName,
  work: (span: Span) => Promise<T>,
  options: WithSpanOptions = {},
): Promise<T> {
  const parent = options.parent ?? context.active();
  return getTracer().startActiveSpan(
    name,
    {
      kind: options.kind ?? SpanKind.INTERNAL,
      attributes: options.attributes,
      links: options.links,
    },
    parent,
    async (span) => {
      try {
        return await work(span);
      } catch (error) {
        recordSpanError(span, error);
        throw error;
      } finally {
        span.end();
      }
    },
  );
}

export function recordSpanError(span: Span, error: unknown): void {
  // Classification only: error messages may contain user or provider text.
  const type = classifyError(error);
  span.setAttribute('error.type', type);
  span.addEvent('exception', { 'exception.type': type });
  span.setStatus({ code: SpanStatusCode.ERROR });
}

/** Adds attributes/events to the active span, if any. Never throws. */
export function annotateActiveSpan(attributes: Attributes): void {
  trace.getActiveSpan()?.setAttributes(attributes);
}

export function addActiveSpanEvent(
  name: string,
  attributes?: Attributes,
): void {
  trace.getActiveSpan()?.addEvent(name, attributes);
}

const ROUTE_PARAMETER = /^:[A-Za-z0-9_]+$/;

/**
 * Normalizes a framework route template so only bounded templates are used
 * for span names and metric labels.
 */
export function normalizeRouteTemplate(path: string): string {
  const withSlash = path.startsWith('/') ? path : `/${path}`;
  const segments = withSlash.split('/').map((segment) => {
    if (ROUTE_PARAMETER.test(segment)) return segment;
    if (segment.startsWith('{') || segment.startsWith('*')) return '{*path}';
    return segment;
  });
  return segments.join('/').replace(/\/+$/, '') || '/';
}

/**
 * Called by Nest when a matched route handler starts. Stores the template on
 * the HTTP instrumentation's request metadata, which becomes `http.route` on
 * the server span name and on `http.server.request.duration`.
 */
/**
 * Marks the request as unrouted until a route handler runs, so 404s and
 * requests rejected before routing get a bounded label instead of none.
 */
export function markRequestUnrouted(): void {
  const metadata = getRPCMetadata(context.active());
  if (metadata?.type === RPCType.HTTP && metadata.route === undefined) {
    metadata.route = UNROUTED;
  }
}

export function recordMatchedRoute(_method: unknown, path: string): void {
  const metadata = getRPCMetadata(context.active());
  if (metadata?.type === RPCType.HTTP) {
    metadata.route = normalizeRouteTemplate(path);
  }
}

// --- Durable W3C context -----------------------------------------------------

const TRACEPARENT_PATTERN =
  /^00-(?!0{32})[0-9a-f]{32}-(?!0{16})[0-9a-f]{16}-[0-9a-f]{2}$/;
const TRACESTATE_MAX_LENGTH = 512;
const TRACESTATE_PATTERN = /^[\x20-\x7e]*$/;

export interface DurableTraceContext {
  traceparent: string | null;
  tracestate: string | null;
}

/**
 * Serializes the active span context for durable storage. Only W3C
 * `traceparent`/`tracestate` are captured; baggage is never stored.
 */
export function captureDurableTraceContext(
  from: Context = context.active(),
): DurableTraceContext {
  const carrier: Record<string, string> = {};
  propagation.inject(from, carrier);
  const traceparent = carrier.traceparent;
  if (!traceparent || !TRACEPARENT_PATTERN.test(traceparent)) {
    return { traceparent: null, tracestate: null };
  }
  const tracestate = carrier.tracestate;
  return {
    traceparent,
    tracestate:
      tracestate &&
      tracestate.length <= TRACESTATE_MAX_LENGTH &&
      TRACESTATE_PATTERN.test(tracestate)
        ? tracestate
        : null,
  };
}

export type DurableContextStatus = 'restored' | 'absent' | 'invalid';

/**
 * Restores a stored context as a parent. Missing or malformed values are a
 * telemetry condition only: callers get a fresh root context and continue.
 */
export function restoreDurableTraceContext(
  stored: Partial<DurableTraceContext> | null | undefined,
): { context: Context; status: DurableContextStatus } {
  const traceparent = stored?.traceparent ?? null;
  if (!traceparent) {
    return { context: ROOT_CONTEXT, status: 'absent' };
  }
  if (!TRACEPARENT_PATTERN.test(traceparent)) {
    return { context: ROOT_CONTEXT, status: 'invalid' };
  }
  const carrier: Record<string, string> = { traceparent };
  const tracestate = stored?.tracestate;
  if (
    tracestate &&
    tracestate.length <= TRACESTATE_MAX_LENGTH &&
    TRACESTATE_PATTERN.test(tracestate)
  ) {
    carrier.tracestate = tracestate;
  }
  const restored = propagation.extract(ROOT_CONTEXT, carrier);
  return trace.getSpanContext(restored)
    ? { context: restored, status: 'restored' }
    : { context: ROOT_CONTEXT, status: 'invalid' };
}

export function isValidTraceparent(value: string): boolean {
  return TRACEPARENT_PATTERN.test(value);
}

/**
 * Method decorator that runs the method inside `withSpan`. The optional
 * attribute factory receives the call arguments and must return bounded,
 * allowlisted `orderflow.*` attributes only.
 */
export function Traced(
  name: SpanName,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- receives the decorated method's arguments
  attributes?: (...args: any[]) => Attributes,
  kind: SpanKind = SpanKind.INTERNAL,
) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- any async method signature
  return function decorate<T extends (...args: any[]) => Promise<unknown>>(
    _target: object,
    _propertyKey: string | symbol,
    descriptor: TypedPropertyDescriptor<T>,
  ): void {
    const original = descriptor.value;
    if (!original) return;
    descriptor.value = function traced(this: unknown, ...args: unknown[]) {
      let initial: Attributes | undefined;
      try {
        initial = attributes?.(...args);
      } catch {
        initial = undefined;
      }
      return withSpan(name, () => original.apply(this, args), {
        attributes: initial,
        kind,
      });
    } as T;
  };
}
