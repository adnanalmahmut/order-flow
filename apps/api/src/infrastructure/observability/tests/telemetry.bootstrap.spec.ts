import { context, metrics, propagation, trace } from '@opentelemetry/api';
import { afterEach, describe, expect, it } from 'vitest';
import { getTelemetryRuntime, startTelemetry } from '../telemetry.bootstrap.js';
import { TELEMETRY_RUNTIME_KEY } from '../telemetry.constants.js';

function resetRegistry(): void {
  delete (globalThis as Record<symbol, unknown>)[TELEMETRY_RUNTIME_KEY];
  trace.disable();
  metrics.disable();
  context.disable();
  propagation.disable();
}

describe('startTelemetry', () => {
  afterEach(async () => {
    await getTelemetryRuntime().shutdown();
    resetRegistry();
  });

  it('is a no-op runtime when the SDK is disabled', () => {
    const runtime = startTelemetry({ role: 'api', env: {} });
    expect(runtime.enabled).toBe(false);
    expect(runtime.logSink).toBeNull();
    // No global provider was registered: spans are non-recording.
    const span = trace.getTracer('x').startSpan('noop');
    expect(span.isRecording()).toBe(false);
    span.end();
  });

  it('keeps one-shot CLI telemetry disabled unless explicitly enabled', () => {
    const runtime = startTelemetry({
      role: 'cli',
      env: { OTEL_SDK_DISABLED: 'false' },
    });
    expect(runtime.enabled).toBe(false);
  });

  it('registers the SDK once per process and identifies the role', async () => {
    const env = {
      OTEL_SDK_DISABLED: 'false',
      // Nothing listens here: startup must not depend on Collector availability.
      OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:9',
      OTEL_EXPORTER_OTLP_TIMEOUT: '200',
      OTEL_TRACES_SAMPLER: 'always_on',
    };
    const first = startTelemetry({ role: 'worker', env });
    const second = startTelemetry({ role: 'api', env });
    expect(second).toBe(first);
    expect(first).toMatchObject({
      enabled: true,
      role: 'worker',
      serviceName: 'orderflow-worker',
    });
    expect(first.logSink).toBeTypeOf('function');

    const span = trace.getTracer('x').startSpan('recorded');
    expect(span.isRecording()).toBe(true);
    span.end();
    first.logSink?.('{"level":30,"msg":"hello"}');

    const started = Date.now();
    await first.shutdown();
    await first.shutdown();
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});
