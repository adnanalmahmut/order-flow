import { setTimeout as sleep } from 'node:timers/promises';
import { context, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import {
  LoggerProvider,
  type LogRecordProcessor,
  type ReadableLogRecord,
} from '@opentelemetry/sdk-logs';
import { AlwaysOnSampler, TracerProvider } from '@opentelemetry/sdk-trace';
import { pinoHttp } from 'pino-http';
import { type RPCMetadata, RPCType, setRPCMetadata } from '@opentelemetry/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getActiveTraceFields } from '../telemetry.context.js';
import { createPinoLogBridge } from '../telemetry.log-bridge.js';

describe('trace context in structured logs', () => {
  const provider = new TracerProvider({ sampler: new AlwaysOnSampler() });
  const tracer = provider.getTracer('test');

  beforeAll(() => {
    context.setGlobalContextManager(new AsyncLocalStorageContextManager());
  });

  afterAll(() => {
    context.disable();
  });

  it('returns no fields outside a span', () => {
    expect(getActiveTraceFields()).toEqual({});
  });

  it('keeps concurrent executions isolated', async () => {
    const lines: Array<Record<string, unknown>> = [];
    const { logger } = pinoHttp(
      { mixin: getActiveTraceFields, base: undefined },
      { write: (line: string) => lines.push(JSON.parse(line)) },
    );

    const run = (name: string, delays: number[]) =>
      tracer.startActiveSpan(name, async (span) => {
        for (const delay of delays) {
          await sleep(delay);
          logger.info({ job: name }, 'step');
        }
        span.end();
        return span.spanContext();
      });

    const contexts = await Promise.all([
      run('job-a', [5, 1, 7, 2]),
      run('job-b', [1, 6, 2, 5]),
      run('job-c', [3, 3, 3, 3]),
    ]);

    expect(lines).toHaveLength(12);
    const byJob = new Map(
      ['job-a', 'job-b', 'job-c'].map((name, i) => [name, contexts[i]!]),
    );
    for (const line of lines) {
      const expected = byJob.get(line.job as string)!;
      expect(line.trace_id).toBe(expected.traceId);
      expect(line.span_id).toBe(expected.spanId);
      expect(line.trace_flags).toBe('01');
    }
    // After the spans finish, the outer context carries no trace.
    logger.info('after');
    expect(lines.at(-1)?.trace_id).toBeUndefined();
  });

  it('bridges only allowlisted, shape-conforming fields with matching trace context', async () => {
    const records: ReadableLogRecord[] = [];
    const capture: LogRecordProcessor = {
      onEmit: (record) => records.push(record),
      forceFlush: () => Promise.resolve(),
      shutdown: () => Promise.resolve(),
    };
    const loggerProvider = new LoggerProvider({ processors: [capture] });
    const bridge = createPinoLogBridge(loggerProvider.getLogger('test'));
    const { logger } = pinoHttp(
      {
        mixin: getActiveTraceFields,
        redact: { paths: ['password', '*.password'], remove: true },
        hooks: {
          streamWrite: (line: string) => {
            bridge(line);
            return line;
          },
        },
      },
      { write: () => undefined },
    );
    // Opaque: matches no secret pattern, so only the allowlist can stop it.
    const marker = 'zqOpaqueMarker7Kd9';

    const spanContext = tracer.startActiveSpan('request', (span) => {
      logger.warn(
        {
          event: 'outbox_delivery_dispatched',
          requestId: 'req-1',
          deliveryId: '3fa85f64-5717-4562-b3fc-2c963f66afa6',
          attempts: 2,
          password: 'hunter2',
          note: marker,
          customerUserId: marker,
          reason: `provider said ${marker}`,
          errorCode: 'PROVIDER_TIMEOUT',
          err: {
            type: 'Error',
            message: marker,
            code: 'ECONNRESET',
            stack: marker,
          },
        },
        'Dispatched',
      );
      logger.error({ context: 'ExceptionsHandler' }, `boom ${marker}`);
      span.end();
      return span.spanContext();
    });

    const [record, frameworkError] = records;
    expect(record?.spanContext?.traceId).toBe(spanContext.traceId);
    expect(record?.spanContext?.spanId).toBe(spanContext.spanId);
    expect(record?.severityText).toBe('WARN');
    expect(record?.body).toBe('Dispatched');
    expect(record?.attributes).toEqual({
      event: 'outbox_delivery_dispatched',
      requestId: 'req-1',
      deliveryId: '3fa85f64-5717-4562-b3fc-2c963f66afa6',
      attempts: 2,
      errorCode: 'PROVIDER_TIMEOUT',
      'error.type': 'ECONNRESET',
    });
    // Framework error lines embed exception text: body is not exported.
    expect(frameworkError?.body).toBe('');
    expect(JSON.stringify(records)).not.toContain(marker);
    await loggerProvider.shutdown();
  });

  it('keeps arbitrary structured values out of production OTLP logs', async () => {
    const records: ReadableLogRecord[] = [];
    const loggerProvider = new LoggerProvider({
      processors: [
        {
          onEmit: (record) => records.push(record),
          forceFlush: () => Promise.resolve(),
          shutdown: () => Promise.resolve(),
        },
      ],
    });
    const bridge = createPinoLogBridge(loggerProvider.getLogger('test'), true);
    const marker = 'syntheticCanary19X8';
    bridge(
      JSON.stringify({
        level: 40,
        event: marker,
        requestId: marker,
        reason: marker,
        msg: marker,
        res: { statusCode: 503 },
      }),
    );
    expect(records[0]?.severityText).toBe('WARN');
    expect(records[0]?.attributes).toEqual({
      'http.response.status_code': 503,
    });
    expect(records[0]?.body).toBe('OrderFlow application event');
    expect(JSON.stringify(records)).not.toContain(marker);
    await loggerProvider.shutdown();
  });

  it('exports the route template from the request context, never the raw path', () => {
    const records: ReadableLogRecord[] = [];
    const loggerProvider = new LoggerProvider({
      processors: [
        {
          onEmit: (record) => records.push(record),
          forceFlush: () => Promise.resolve(),
          shutdown: () => Promise.resolve(),
        },
      ],
    });
    const bridge = createPinoLogBridge(loggerProvider.getLogger('test'));
    const line = (url: string) =>
      JSON.stringify({
        level: 30,
        msg: 'request completed',
        req: { method: 'GET', url },
        res: { statusCode: 404 },
      });
    const metadata = {
      type: RPCType.HTTP,
      span: trace.wrapSpanContext({
        traceId: '0af7651916cd43dd8448eb211c80319c',
        spanId: 'b7ad6b7169203331',
        traceFlags: 1,
      }),
    } as RPCMetadata;
    context.with(setRPCMetadata(context.active(), metadata), () => {
      metadata.route = '/api/v1/stores/:slug';
      bridge(line('/api/v1/stores/%2Fzq%40Opaque%3Ftoken%3Dabc'));
      metadata.route = undefined;
      bridge(line('/zqOpaque/unknown/%2e%2e'));
    });
    expect(records.map((r) => r.attributes)).toEqual([
      {
        'http.request.method': 'GET',
        'http.route': '/api/v1/stores/:slug',
        'http.response.status_code': 404,
      },
      {
        'http.request.method': 'GET',
        'http.route': '(unrouted)',
        'http.response.status_code': 404,
      },
    ]);
    expect(JSON.stringify(records)).not.toContain('Opaque');
  });

  it('isolates trace context per span even without a parent', () => {
    expect(trace.getActiveSpan()).toBeUndefined();
  });
});
