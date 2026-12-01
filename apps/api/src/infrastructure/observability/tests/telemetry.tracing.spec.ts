import {
  context,
  defaultTextMapGetter,
  propagation,
  ROOT_CONTEXT,
  SpanStatusCode,
  trace,
} from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { RPCType, setRPCMetadata } from '@opentelemetry/core';
import {
  AlwaysOnSampler,
  type ReadableSpan,
  type SpanProcessor,
  TracerProvider,
} from '@opentelemetry/sdk-trace';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { OrderflowPropagator } from '../telemetry.propagation.js';
import {
  captureDurableTraceContext,
  normalizeRouteTemplate,
  recordMatchedRoute,
  restoreDurableTraceContext,
  SPAN,
  Traced,
  withSpan,
} from '../telemetry.tracing.js';

const ended: ReadableSpan[] = [];
const capture: SpanProcessor = {
  onStart: () => undefined,
  onEnd: (span) => ended.push(span),
  forceFlush: () => Promise.resolve(),
  shutdown: () => Promise.resolve(),
};

beforeAll(() => {
  context.setGlobalContextManager(new AsyncLocalStorageContextManager());
  propagation.setGlobalPropagator(new OrderflowPropagator());
  trace.setGlobalTracerProvider(
    new TracerProvider({
      sampler: new AlwaysOnSampler(),
      spanProcessors: [capture],
    }),
  );
});

afterAll(() => {
  trace.disable();
  context.disable();
  propagation.disable();
});

beforeEach(() => {
  ended.length = 0;
});

describe('durable trace context', () => {
  it('captures only a valid W3C traceparent from the active span', async () => {
    expect(captureDurableTraceContext()).toEqual({
      traceparent: null,
      tracestate: null,
    });
    await withSpan(SPAN.checkoutCreate, async (span) => {
      const { traceId, spanId } = span.spanContext();
      expect(captureDurableTraceContext()).toEqual({
        traceparent: `00-${traceId}-${spanId}-01`,
        tracestate: null,
      });
    });
  });

  it('restores stored context and classifies missing or invalid values', () => {
    const traceparent =
      '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01';
    const restored = restoreDurableTraceContext({
      traceparent,
      tracestate: 'vendor=value',
    });
    expect(restored.status).toBe('restored');
    expect(trace.getSpanContext(restored.context)).toMatchObject({
      traceId: '0af7651916cd43dd8448eb211c80319c',
      spanId: 'b7ad6b7169203331',
      isRemote: true,
    });

    expect(restoreDurableTraceContext(null)).toEqual({
      context: ROOT_CONTEXT,
      status: 'absent',
    });
    for (const invalid of [
      '00-00000000000000000000000000000000-b7ad6b7169203331-01',
      '00-0af7651916cd43dd8448eb211c80319c-0000000000000000-01',
      'not-a-traceparent',
      `00-${'a'.repeat(32)}-${'b'.repeat(16)}-01-extra`,
    ]) {
      expect(restoreDurableTraceContext({ traceparent: invalid }).status).toBe(
        'invalid',
      );
    }
  });
});

describe('OrderflowPropagator', () => {
  const traceparent = '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01';

  it('ignores caller trace context on signed third-party callbacks', () => {
    const fromStripe = propagation.extract(
      ROOT_CONTEXT,
      { traceparent, 'stripe-signature': 't=1,v1=abc' },
      defaultTextMapGetter,
    );
    expect(trace.getSpanContext(fromStripe)).toBeUndefined();

    const regular = propagation.extract(
      ROOT_CONTEXT,
      { traceparent },
      defaultTextMapGetter,
    );
    expect(trace.getSpanContext(regular)?.traceId).toBe(
      '0af7651916cd43dd8448eb211c80319c',
    );
  });

  it('never propagates baggage', () => {
    expect(new OrderflowPropagator().fields()).toEqual([
      'traceparent',
      'tracestate',
    ]);
  });
});

describe('spans', () => {
  it('records sanitized errors and rethrows the original error', async () => {
    const error = Object.assign(new Error('failed for customer@example.com'), {
      code: 'CHECKOUT_INVALID_STATE',
    });
    await expect(
      withSpan(SPAN.checkoutCancel, async () => {
        throw error;
      }),
    ).rejects.toBe(error);
    const [span] = ended;
    expect(span?.status.code).toBe(SpanStatusCode.ERROR);
    expect(span?.attributes['error.type']).toBe('CHECKOUT_INVALID_STATE');
    expect(JSON.stringify(span?.events)).not.toContain('customer@example.com');
  });

  it('decorates methods with stable names and argument-derived attributes', async () => {
    class Service {
      calls = 0;
      @Traced(SPAN.paymentReconcile, (paymentId: string) => ({
        'orderflow.payment.id': paymentId,
      }))
      async reconcile(paymentId: string): Promise<string> {
        this.calls += 1;
        return `done:${paymentId}`;
      }
    }
    const service = new Service();
    await expect(service.reconcile('p-1')).resolves.toBe('done:p-1');
    expect(service.calls).toBe(1);
    expect(ended[0]?.name).toBe('payment.reconcile');
    expect(ended[0]?.attributes['orderflow.payment.id']).toBe('p-1');
  });

  it('nests spans and keeps concurrent executions isolated', async () => {
    const results = await Promise.all(
      [1, 2, 3].map((n) =>
        withSpan(SPAN.outboxRelay, async (outer) =>
          withSpan(SPAN.outboxDispatch, async (inner) => {
            await new Promise((r) => setTimeout(r, 5 * (4 - n)));
            return {
              outer: outer.spanContext(),
              parent: (inner as unknown as ReadableSpan).parentSpanContext,
            };
          }),
        ),
      ),
    );
    for (const { outer, parent } of results) {
      expect(parent?.spanId).toBe(outer.spanId);
    }
  });
});

describe('route templates', () => {
  it('normalizes framework templates', () => {
    expect(normalizeRouteTemplate('api/v1/checkouts/:checkoutId/')).toBe(
      '/api/v1/checkouts/:checkoutId',
    );
    expect(normalizeRouteTemplate('/api/auth/{*path}')).toBe(
      '/api/auth/{*path}',
    );
  });

  it('stores the matched template on HTTP request metadata', () => {
    const metadata: { type: RPCType.HTTP; route?: string; span: never } = {
      type: RPCType.HTTP,
      span: trace.wrapSpanContext({
        traceId: '0af7651916cd43dd8448eb211c80319c',
        spanId: 'b7ad6b7169203331',
        traceFlags: 1,
      }) as never,
    };
    context.with(setRPCMetadata(ROOT_CONTEXT, metadata), () =>
      recordMatchedRoute('GET', '/api/v1/stores/:storeId'),
    );
    expect(metadata.route).toBe('/api/v1/stores/:storeId');
    // Outside an HTTP request it is a no-op.
    expect(() => recordMatchedRoute('GET', '/x')).not.toThrow();
  });
});
