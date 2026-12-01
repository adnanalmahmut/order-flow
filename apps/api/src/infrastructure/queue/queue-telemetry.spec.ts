import { context, propagation, ROOT_CONTEXT, trace } from '@opentelemetry/api';
import { W3CTraceContextPropagator } from '@opentelemetry/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { QueueContextManager } from './queue-telemetry.js';

describe('QueueContextManager', () => {
  const manager = new QueueContextManager();
  const traceparent = '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01';

  beforeAll(() => {
    propagation.setGlobalPropagator(new W3CTraceContextPropagator());
  });

  afterAll(() => {
    propagation.disable();
  });

  it('round-trips W3C context through job metadata', () => {
    const ctx = manager.fromMetadata(
      ROOT_CONTEXT,
      JSON.stringify({ traceparent, baggage: 'user=1', other: 'x' }),
    );
    expect(trace.getSpanContext(ctx)?.spanId).toBe('b7ad6b7169203331');
    expect(JSON.parse(manager.getMetadata(ctx))).toEqual({ traceparent });
  });

  it('tolerates malformed, oversized and foreign metadata', () => {
    for (const metadata of [
      '{not json',
      '[]',
      'null',
      JSON.stringify({ traceparent: 'garbage' }),
      JSON.stringify({ traceparent: 'x'.repeat(5_000) }),
      undefined as unknown as string,
    ]) {
      const ctx = manager.fromMetadata(context.active(), metadata);
      expect(trace.getSpanContext(ctx)).toBeUndefined();
    }
  });
});
