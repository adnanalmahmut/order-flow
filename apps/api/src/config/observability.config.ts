import { registerAs } from '@nestjs/config';
import { z } from 'zod';

const SAMPLERS = [
  'always_on',
  'always_off',
  'traceidratio',
  'parentbased_always_on',
  'parentbased_always_off',
  'parentbased_traceidratio',
] as const;

export type TraceSamplerName = (typeof SAMPLERS)[number];

const positiveInt = (min: number, max: number, fallback: number) =>
  z.coerce.number().int().min(min).max(max).default(fallback);

const schema = z
  .object({
    NODE_ENV: z
      .enum(['development', 'test', 'staging', 'production'])
      .default('development'),

    // Standard OpenTelemetry switch; telemetry stays off unless explicitly enabled.
    OTEL_SDK_DISABLED: z.stringbool().default(true),

    OTEL_EXPORTER_OTLP_ENDPOINT: z
      .url({ protocol: /^https?$/ })
      .default('http://localhost:4318')
      .transform((value) => value.replace(/\/+$/, '')),
    // http/json exists for deterministic test receivers; production uses http/protobuf.
    OTEL_EXPORTER_OTLP_PROTOCOL: z
      .enum(['http/protobuf', 'http/json'])
      .default('http/protobuf'),
    OTEL_EXPORTER_OTLP_TIMEOUT: positiveInt(100, 30_000, 3_000),

    OTEL_TRACES_SAMPLER: z.enum(SAMPLERS).default('parentbased_traceidratio'),
    OTEL_TRACES_SAMPLER_ARG: z.coerce.number().min(0).max(1).default(0.1),

    OTEL_METRIC_EXPORT_INTERVAL: positiveInt(1_000, 300_000, 15_000),

    OTEL_BSP_MAX_QUEUE_SIZE: positiveInt(1, 65_536, 2_048),
    OTEL_BSP_MAX_EXPORT_BATCH_SIZE: positiveInt(1, 65_536, 512),
    OTEL_BSP_SCHEDULE_DELAY: positiveInt(100, 60_000, 5_000),
    OTEL_BSP_EXPORT_TIMEOUT: positiveInt(100, 30_000, 3_000),

    // Exactly one log path: OTLP from the in-process Pino bridge, or none when a
    // platform agent already ships stdout. Never both, to avoid duplicate records.
    OTEL_LOGS_EXPORTER: z.enum(['otlp', 'none']).default('otlp'),

    OTEL_SERVICE_INSTANCE_ID: z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9._:-]{1,128}$/)
      .optional(),

    ORDERFLOW_RELEASE_VERSION: z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9._+-]{1,64}$/)
      .optional(),

    // Durable backlog observation (worker only). Disable on replicas when a
    // single authoritative observer per environment is preferred.
    ORDERFLOW_BACKLOG_OBSERVER_ENABLED: z.stringbool().default(true),
    ORDERFLOW_BACKLOG_OBSERVATION_INTERVAL_MS: positiveInt(
      5_000,
      300_000,
      20_000,
    ),
    // Upper bound on rows counted per backlog state per observation.
    ORDERFLOW_BACKLOG_COUNT_CAP: positiveInt(1, 100_000, 10_000),

    // One-shot operator commands are not long-lived services; keep them dark by default.
    ORDERFLOW_TELEMETRY_CLI_ENABLED: z.stringbool().default(false),
  })
  .refine(
    (env) => env.OTEL_BSP_MAX_EXPORT_BATCH_SIZE <= env.OTEL_BSP_MAX_QUEUE_SIZE,
    {
      message:
        'OTEL_BSP_MAX_EXPORT_BATCH_SIZE must not exceed OTEL_BSP_MAX_QUEUE_SIZE',
      path: ['OTEL_BSP_MAX_EXPORT_BATCH_SIZE'],
    },
  );

export interface ObservabilitySettings {
  enabled: boolean;
  deploymentEnvironment: 'development' | 'test' | 'staging' | 'production';
  releaseVersion: string | undefined;
  serviceInstanceId: string | undefined;
  exporter: {
    endpoint: string;
    protocol: 'http/protobuf' | 'http/json';
    timeoutMs: number;
  };
  traces: {
    sampler: TraceSamplerName;
    samplerRatio: number;
    batch: {
      maxQueueSize: number;
      maxExportBatchSize: number;
      scheduledDelayMs: number;
      exportTimeoutMs: number;
    };
  };
  metrics: { exportIntervalMs: number };
  logs: { exporter: 'otlp' | 'none' };
  backlog: { observerEnabled: boolean; intervalMs: number; countCap: number };
  cliEnabled: boolean;
}

/**
 * Pure parser shared by the Nest configuration namespace and the pre-Nest
 * telemetry bootstrap, which must run before any instrumented module loads.
 */
export function parseObservabilitySettings(
  env: NodeJS.ProcessEnv,
): ObservabilitySettings {
  const parsed = schema.parse(env);
  return {
    enabled: !parsed.OTEL_SDK_DISABLED,
    deploymentEnvironment: parsed.NODE_ENV,
    releaseVersion: parsed.ORDERFLOW_RELEASE_VERSION,
    serviceInstanceId: parsed.OTEL_SERVICE_INSTANCE_ID,
    exporter: {
      endpoint: parsed.OTEL_EXPORTER_OTLP_ENDPOINT,
      protocol: parsed.OTEL_EXPORTER_OTLP_PROTOCOL,
      timeoutMs: parsed.OTEL_EXPORTER_OTLP_TIMEOUT,
    },
    traces: {
      sampler: parsed.OTEL_TRACES_SAMPLER,
      samplerRatio: parsed.OTEL_TRACES_SAMPLER_ARG,
      batch: {
        maxQueueSize: parsed.OTEL_BSP_MAX_QUEUE_SIZE,
        maxExportBatchSize: parsed.OTEL_BSP_MAX_EXPORT_BATCH_SIZE,
        scheduledDelayMs: parsed.OTEL_BSP_SCHEDULE_DELAY,
        exportTimeoutMs: parsed.OTEL_BSP_EXPORT_TIMEOUT,
      },
    },
    metrics: { exportIntervalMs: parsed.OTEL_METRIC_EXPORT_INTERVAL },
    logs: { exporter: parsed.OTEL_LOGS_EXPORTER },
    backlog: {
      observerEnabled: parsed.ORDERFLOW_BACKLOG_OBSERVER_ENABLED,
      intervalMs: parsed.ORDERFLOW_BACKLOG_OBSERVATION_INTERVAL_MS,
      countCap: parsed.ORDERFLOW_BACKLOG_COUNT_CAP,
    },
    cliEnabled: parsed.ORDERFLOW_TELEMETRY_CLI_ENABLED,
  };
}

export default registerAs('observability', () =>
  parseObservabilitySettings(process.env),
);
