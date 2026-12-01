import { describe, expect, it } from 'vitest';
import { parseObservabilitySettings } from './observability.config.js';

describe('observability configuration', () => {
  it('is disabled by default with the documented initial values', () => {
    expect(parseObservabilitySettings({})).toEqual({
      enabled: false,
      deploymentEnvironment: 'development',
      releaseVersion: undefined,
      serviceInstanceId: undefined,
      exporter: {
        endpoint: 'http://localhost:4318',
        protocol: 'http/protobuf',
        timeoutMs: 3_000,
      },
      traces: {
        sampler: 'parentbased_traceidratio',
        samplerRatio: 0.1,
        batch: {
          maxQueueSize: 2_048,
          maxExportBatchSize: 512,
          scheduledDelayMs: 5_000,
          exportTimeoutMs: 3_000,
        },
      },
      metrics: { exportIntervalMs: 15_000 },
      logs: { exporter: 'otlp' },
      backlog: { observerEnabled: true, intervalMs: 20_000, countCap: 10_000 },
      cliEnabled: false,
    });
  });

  it('accepts the standard OpenTelemetry variables', () => {
    const settings = parseObservabilitySettings({
      NODE_ENV: 'production',
      OTEL_SDK_DISABLED: 'false',
      OTEL_EXPORTER_OTLP_ENDPOINT: 'https://collector.internal:4318/',
      OTEL_EXPORTER_OTLP_PROTOCOL: 'http/json',
      OTEL_TRACES_SAMPLER: 'parentbased_always_on',
      OTEL_TRACES_SAMPLER_ARG: '1',
      OTEL_LOGS_EXPORTER: 'none',
      OTEL_SERVICE_INSTANCE_ID: 'api-7c9f',
      ORDERFLOW_RELEASE_VERSION: '0.6.0',
    });
    expect(settings).toMatchObject({
      enabled: true,
      deploymentEnvironment: 'production',
      releaseVersion: '0.6.0',
      serviceInstanceId: 'api-7c9f',
      exporter: {
        endpoint: 'https://collector.internal:4318',
        protocol: 'http/json',
      },
      traces: { sampler: 'parentbased_always_on', samplerRatio: 1 },
      logs: { exporter: 'none' },
    });
  });

  it('rejects unsupported protocols, ratios and inconsistent batch bounds', () => {
    expect(() =>
      parseObservabilitySettings({ OTEL_EXPORTER_OTLP_PROTOCOL: 'grpc' }),
    ).toThrow();
    expect(() =>
      parseObservabilitySettings({ OTEL_TRACES_SAMPLER_ARG: '1.5' }),
    ).toThrow();
    expect(() =>
      parseObservabilitySettings({
        OTEL_BSP_MAX_QUEUE_SIZE: '100',
        OTEL_BSP_MAX_EXPORT_BATCH_SIZE: '200',
      }),
    ).toThrow();
    expect(() =>
      parseObservabilitySettings({ OTEL_EXPORTER_OTLP_ENDPOINT: 'ftp://x' }),
    ).toThrow();
  });
});
