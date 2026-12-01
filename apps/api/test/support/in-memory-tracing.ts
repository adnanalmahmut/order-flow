import { context, propagation, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import {
  AlwaysOnSampler,
  InMemorySpanExporter,
  type ReadableSpan,
  SimpleSpanProcessor,
  TracerProvider,
} from '@opentelemetry/sdk-trace';
import {
  LoggerProvider,
  type ReadableLogRecord,
} from '@opentelemetry/sdk-logs';
import { TELEMETRY_RUNTIME_KEY } from '../../src/infrastructure/observability/telemetry.constants.js';
import { createPinoLogBridge } from '../../src/infrastructure/observability/telemetry.log-bridge.js';
import { OrderflowPropagator } from '../../src/infrastructure/observability/telemetry.propagation.js';
import { SanitizingSpanExporter } from '../../src/infrastructure/observability/telemetry.sanitizer.js';

/**
 * Registers an in-process tracer with an in-memory exporter behind the same
 * sanitizing exporter production uses, and marks telemetry as enabled so
 * runtime-gated integrations (BullMQ adapter, log bridge) activate.
 */
export function installInMemoryTracing() {
  const exporter = new InMemorySpanExporter();
  const provider = new TracerProvider({
    sampler: new AlwaysOnSampler(),
    spanProcessors: [
      new SimpleSpanProcessor({
        exporter: new SanitizingSpanExporter(exporter),
      }),
    ],
  });
  // Bridged log records, captured synchronously as production would export them.
  const logRecords: ReadableLogRecord[] = [];
  const loggerProvider = new LoggerProvider({
    processors: [
      {
        onEmit: (record) => logRecords.push(record),
        forceFlush: () => Promise.resolve(),
        shutdown: () => Promise.resolve(),
      },
    ],
  });
  const logSink = createPinoLogBridge(loggerProvider.getLogger('test'));
  context.setGlobalContextManager(new AsyncLocalStorageContextManager());
  propagation.setGlobalPropagator(new OrderflowPropagator());
  trace.setGlobalTracerProvider(provider);
  (globalThis as Record<symbol, unknown>)[TELEMETRY_RUNTIME_KEY] = {
    enabled: true,
    role: 'worker',
    serviceName: 'orderflow-worker',
    serviceInstanceId: 'test',
    logSink,
    forceFlush: () => Promise.resolve(),
    shutdown: () => Promise.resolve(),
  };

  return {
    exporter,
    logRecords,
    spans: (): ReadableSpan[] => exporter.getFinishedSpans(),
    byName: (name: string): ReadableSpan[] =>
      exporter.getFinishedSpans().filter((s) => s.name === name),
    async uninstall(): Promise<void> {
      delete (globalThis as Record<symbol, unknown>)[TELEMETRY_RUNTIME_KEY];
      await provider.shutdown();
      trace.disable();
      context.disable();
      propagation.disable();
    },
  };
}

export function parentSpanId(span: ReadableSpan): string | undefined {
  return span.parentSpanContext?.spanId;
}
