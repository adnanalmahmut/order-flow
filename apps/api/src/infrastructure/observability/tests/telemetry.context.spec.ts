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

  it('bridges already-redacted Pino lines with matching trace context', async () => {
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

    const spanContext = tracer.startActiveSpan('request', (span) => {
      logger.warn(
        {
          event: 'outbox_delivery_dispatched',
          requestId: 'req-1',
          password: 'hunter2',
          sessionToken: 'tok',
          customerEmail: 'customer@example.com',
          note: 'contact customer@example.com',
          service: 'orderflow-worker',
          err: { type: 'Error', message: 'failed for a@b.test', stack: 'x' },
        },
        'Dispatched',
      );
      span.end();
      return span.spanContext();
    });

    const [record] = records;
    expect(record?.spanContext?.traceId).toBe(spanContext.traceId);
    expect(record?.spanContext?.spanId).toBe(spanContext.spanId);
    expect(record?.severityText).toBe('WARN');
    expect(record?.body).toBe('Dispatched');
    expect(record?.attributes).toEqual({
      event: 'outbox_delivery_dispatched',
      requestId: 'req-1',
      note: 'contact [redacted-email]',
      'err.type': 'Object',
      'err.message': 'failed for [redacted-email]',
    });
    await loggerProvider.shutdown();
  });

  it('isolates trace context per span even without a parent', () => {
    expect(trace.getActiveSpan()).toBeUndefined();
  });
});
