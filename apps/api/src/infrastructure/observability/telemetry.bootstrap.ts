import { randomUUID } from 'node:crypto';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import {
  context,
  diag,
  DiagLogLevel,
  logs,
  metrics,
  propagation,
  trace,
} from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { setGlobalErrorHandler } from '@opentelemetry/core';
import { OTLPLogExporter as OTLPJsonLogExporter } from '@opentelemetry/exporter-logs-otlp-http';
import { OTLPLogExporter as OTLPProtoLogExporter } from '@opentelemetry/exporter-logs-otlp-proto';
import { OTLPMetricExporter as OTLPJsonMetricExporter } from '@opentelemetry/exporter-metrics-otlp-http';
import { OTLPMetricExporter as OTLPProtoMetricExporter } from '@opentelemetry/exporter-metrics-otlp-proto';
import { OTLPTraceExporter as OTLPJsonTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { OTLPTraceExporter as OTLPProtoTraceExporter } from '@opentelemetry/exporter-trace-otlp-proto';
import { registerInstrumentations } from '@opentelemetry/instrumentation';
import { resourceFromAttributes } from '@opentelemetry/resources';
import {
  BatchLogRecordProcessor,
  LoggerProvider,
} from '@opentelemetry/sdk-logs';
import {
  MeterProvider,
  PeriodicExportingMetricReader,
} from '@opentelemetry/sdk-metrics';
import {
  AlwaysOffSampler,
  AlwaysOnSampler,
  BatchSpanProcessor,
  ParentBasedSampler,
  type Sampler,
  TraceIdRatioBasedSampler,
  TracerProvider,
} from '@opentelemetry/sdk-trace';
import {
  ATTR_SERVICE_NAME,
  ATTR_SERVICE_VERSION,
} from '@opentelemetry/semantic-conventions';
import {
  type ObservabilitySettings,
  parseObservabilitySettings,
} from '../../config/observability.config.js';
import {
  resolveBuildVersion,
  TELEMETRY_DIAGNOSTIC_WINDOW_MS,
  TELEMETRY_RUNTIME_KEY,
  TELEMETRY_SCOPE_NAME,
  TELEMETRY_SERVICE_NAMES,
  TELEMETRY_SERVICE_NAMESPACE,
  TELEMETRY_SPAN_LIMITS,
  type TelemetryRole,
} from './telemetry.constants.js';
import { RateLimitedDiagnostics } from './telemetry.diagnostics.js';
import {
  createInstrumentations,
  enableRedisClientMetrics,
  INSTRUMENTED_MODULES,
} from './telemetry.instrumentations.js';
import { registerProcessMetrics } from './telemetry.process-metrics.js';
import { createPinoLogBridge } from './telemetry.log-bridge.js';
import { OrderflowPropagator } from './telemetry.propagation.js';
import {
  createMetricViews,
  GaugeDeltaMetricExporter,
} from './telemetry.views.js';
import { SanitizingSpanExporter } from './telemetry.sanitizer.js';

export interface TelemetryRuntime {
  readonly enabled: boolean;
  readonly role: TelemetryRole;
  readonly serviceName: string;
  readonly serviceInstanceId: string;
  /** Pino `hooks.streamWrite` sink; null when OTLP log export is off. */
  readonly logSink: ((line: string) => void) | null;
  forceFlush(): Promise<void>;
  /** Idempotent; bounded by the exporter timeout so shutdown cannot hang. */
  shutdown(): Promise<void>;
}

type GlobalWithTelemetry = typeof globalThis & {
  [TELEMETRY_RUNTIME_KEY]?: TelemetryRuntime;
};

function createDisabledRuntime(
  role: TelemetryRole,
  serviceInstanceId: string,
): TelemetryRuntime {
  return {
    enabled: false,
    role,
    serviceName: TELEMETRY_SERVICE_NAMES[role],
    serviceInstanceId,
    logSink: null,
    forceFlush: () => Promise.resolve(),
    shutdown: () => Promise.resolve(),
  };
}

/** The runtime registered by `startTelemetry`, or a disabled no-op runtime. */
export function getTelemetryRuntime(): TelemetryRuntime {
  return (
    (globalThis as GlobalWithTelemetry)[TELEMETRY_RUNTIME_KEY] ??
    createDisabledRuntime('api', 'unregistered')
  );
}

function createSampler(settings: ObservabilitySettings['traces']): Sampler {
  const ratio = new TraceIdRatioBasedSampler(settings.samplerRatio);
  // Remote callers cannot force sampling: remote parents are re-sampled by
  // trace-id ratio instead of honoring their sampled flag.
  const parentBased = (root: Sampler) =>
    new ParentBasedSampler({
      root,
      remoteParentSampled: root,
      remoteParentNotSampled: root,
    });
  switch (settings.sampler) {
    case 'always_on':
      return new AlwaysOnSampler();
    case 'always_off':
      return new AlwaysOffSampler();
    case 'traceidratio':
      return ratio;
    case 'parentbased_always_on':
      return parentBased(new AlwaysOnSampler());
    case 'parentbased_always_off':
      return parentBased(new AlwaysOffSampler());
    case 'parentbased_traceidratio':
      return parentBased(ratio);
  }
}

function createExporters(settings: ObservabilitySettings) {
  const { endpoint, protocol, timeoutMs } = settings.exporter;
  const options = (path: string) => ({
    url: `${endpoint}${path}`,
    timeoutMillis: timeoutMs,
    // Explicit, empty headers: never inherit credentials from ambient env vars
    // that this configuration contract does not declare.
    headers: {},
  });
  if (protocol === 'http/json') {
    return {
      traces: new OTLPJsonTraceExporter(options('/v1/traces')),
      metrics: new OTLPJsonMetricExporter(options('/v1/metrics')),
      logs: new OTLPJsonLogExporter(options('/v1/logs')),
    };
  }
  return {
    traces: new OTLPProtoTraceExporter(options('/v1/traces')),
    metrics: new OTLPProtoMetricExporter(options('/v1/metrics')),
    logs: new OTLPProtoLogExporter(options('/v1/logs')),
  };
}

/**
 * Loads instrumented CommonJS packages through `require` right after the
 * instrumentations are enabled. ESM `import` of these packages resolves to the
 * same CommonJS module instance, so the bundled application sees the patched
 * prototypes without relying on an experimental ESM loader hook.
 */
function preloadInstrumentedModules(diagnostics: RateLimitedDiagnostics): void {
  const load = createRequire(import.meta.url);
  for (const moduleName of INSTRUMENTED_MODULES) {
    try {
      load(moduleName);
    } catch (error) {
      diagnostics.report(`instrumentation_preload_${moduleName}`, error);
    }
  }
  syncBuiltinESMExports();
  try {
    enableRedisClientMetrics(load);
  } catch (error) {
    diagnostics.report('redis_client_metrics', error);
  }
}

export interface StartTelemetryOptions {
  role: TelemetryRole;
  env?: NodeJS.ProcessEnv;
}

/**
 * Starts the OpenTelemetry SDK for one runtime process. Must be called before
 * any instrumented dependency (pg, ioredis, redis, http) is imported, which is
 * why entrypoints load the application through a dynamic import afterwards.
 */
export function startTelemetry(
  options: StartTelemetryOptions,
): TelemetryRuntime {
  const registry = globalThis as GlobalWithTelemetry;
  const existing = registry[TELEMETRY_RUNTIME_KEY];
  if (existing) {
    return existing;
  }

  const settings = parseObservabilitySettings(options.env ?? process.env);
  const serviceInstanceId = settings.serviceInstanceId ?? randomUUID();
  const enabled =
    settings.enabled && (options.role !== 'cli' || settings.cliEnabled);

  if (!enabled) {
    const disabled = createDisabledRuntime(options.role, serviceInstanceId);
    registry[TELEMETRY_RUNTIME_KEY] = disabled;
    return disabled;
  }

  const serviceName = TELEMETRY_SERVICE_NAMES[options.role];
  const strict =
    settings.deploymentEnvironment === 'staging' ||
    settings.deploymentEnvironment === 'production';
  const diagnostics = new RateLimitedDiagnostics(
    serviceName,
    TELEMETRY_DIAGNOSTIC_WINDOW_MS,
  );
  diag.setLogger(diagnostics.asDiagLogger(), DiagLogLevel.WARN);
  setGlobalErrorHandler((error) => diagnostics.report('export_failure', error));

  const resource = resourceFromAttributes({
    [ATTR_SERVICE_NAME]: serviceName,
    [ATTR_SERVICE_VERSION]: settings.releaseVersion ?? resolveBuildVersion(),
    'service.namespace': TELEMETRY_SERVICE_NAMESPACE,
    'service.instance.id': serviceInstanceId,
    'deployment.environment.name': settings.deploymentEnvironment,
  });

  const exporters = createExporters(settings);
  const batch = settings.traces.batch;

  const tracerProvider = new TracerProvider({
    resource,
    sampler: createSampler(settings.traces),
    spanLimits: TELEMETRY_SPAN_LIMITS,
    spanProcessors: [
      new BatchSpanProcessor({
        exporter: new SanitizingSpanExporter(exporters.traces),
        maxQueueSize: batch.maxQueueSize,
        maxExportBatchSize: batch.maxExportBatchSize,
        scheduledDelayMillis: batch.scheduledDelayMs,
        exportTimeoutMillis: batch.exportTimeoutMs,
      }),
    ],
  });

  const meterProvider = new MeterProvider({
    resource,
    views: createMetricViews(),
    readers: [
      new PeriodicExportingMetricReader({
        exporter: new GaugeDeltaMetricExporter(exporters.metrics),
        exportIntervalMillis: settings.metrics.exportIntervalMs,
        exportTimeoutMillis: Math.min(
          settings.exporter.timeoutMs,
          settings.metrics.exportIntervalMs,
        ),
      }),
    ],
  });

  const loggerProvider =
    settings.logs.exporter === 'otlp'
      ? new LoggerProvider({
          resource,
          processors: [
            new BatchLogRecordProcessor({
              exporter: exporters.logs,
              maxQueueSize: batch.maxQueueSize,
              maxExportBatchSize: batch.maxExportBatchSize,
              scheduledDelayMillis: batch.scheduledDelayMs,
              exportTimeoutMillis: batch.exportTimeoutMs,
            }),
          ],
        })
      : null;

  context.setGlobalContextManager(new AsyncLocalStorageContextManager());
  // W3C trace context only: baggage is deliberately not propagated.
  propagation.setGlobalPropagator(new OrderflowPropagator(strict));
  trace.setGlobalTracerProvider(tracerProvider);
  metrics.setGlobalMeterProvider(meterProvider);
  if (loggerProvider) {
    logs.setGlobalLoggerProvider(loggerProvider);
  }

  registerProcessMetrics(meterProvider);

  const disableInstrumentations = registerInstrumentations({
    instrumentations: createInstrumentations(options.role, {
      exporterEndpoint: settings.exporter.endpoint,
    }),
    tracerProvider,
    meterProvider,
  });
  preloadInstrumentedModules(diagnostics);

  const logSink = loggerProvider
    ? createPinoLogBridge(
        loggerProvider.getLogger(TELEMETRY_SCOPE_NAME),
        strict,
      )
    : null;

  const deadlineMs = settings.exporter.timeoutMs;
  let shutdownPromise: Promise<void> | null = null;

  const runtime: TelemetryRuntime = {
    enabled: true,
    role: options.role,
    serviceName,
    serviceInstanceId,
    logSink: logSink
      ? (line) => {
          if (shutdownPromise) return;
          try {
            logSink(line);
          } catch (error) {
            diagnostics.report('log_bridge_failure', error);
          }
        }
      : null,
    async forceFlush() {
      await withDeadline(
        Promise.allSettled([
          tracerProvider.forceFlush(),
          meterProvider.forceFlush(),
          loggerProvider?.forceFlush(),
        ]),
        deadlineMs,
      );
    },
    shutdown() {
      shutdownPromise ??= (async () => {
        disableInstrumentations();
        const completed = await withDeadline(
          Promise.allSettled([
            tracerProvider.shutdown(),
            meterProvider.shutdown(),
            loggerProvider?.shutdown(),
          ]),
          deadlineMs,
        );
        if (!completed) {
          diagnostics.report(
            'shutdown_deadline_exceeded',
            `Telemetry flush exceeded ${deadlineMs}ms; remaining data dropped`,
          );
        }
      })();
      return shutdownPromise;
    },
  };

  registry[TELEMETRY_RUNTIME_KEY] = runtime;
  return runtime;
}

async function withDeadline(
  work: Promise<unknown>,
  deadlineMs: number,
): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), deadlineMs);
    timer.unref?.();
  });
  try {
    return await Promise.race([work.then(() => true as const), timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
