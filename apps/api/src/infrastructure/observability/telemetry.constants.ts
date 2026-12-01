export const TELEMETRY_SERVICE_NAMESPACE = 'orderflow';

export type TelemetryRole = 'api' | 'worker' | 'cli';

export const TELEMETRY_SERVICE_NAMES: Record<TelemetryRole, string> = {
  api: 'orderflow-api',
  worker: 'orderflow-worker',
  cli: 'orderflow-cli',
};

/** Instrumentation scope for all application-owned spans and metrics. */
export const TELEMETRY_SCOPE_NAME = 'orderflow';

/** Process-wide registry key; survives duplicate module copies of this file. */
export const TELEMETRY_RUNTIME_KEY = Symbol.for('orderflow.telemetry.runtime');

/** Exporter/SDK diagnostics are emitted at most once per window per category. */
export const TELEMETRY_DIAGNOSTIC_WINDOW_MS = 60_000;

/** Bounds applied to every span regardless of instrumentation. */
export const TELEMETRY_SPAN_LIMITS = {
  attributeValueLengthLimit: 256,
  attributeCountLimit: 64,
  eventCountLimit: 32,
  linkCountLimit: 16,
  attributePerEventCountLimit: 16,
  attributePerLinkCountLimit: 8,
} as const;

/** Health probes are high-frequency and carry no diagnostic value as traces. */
export const TELEMETRY_IGNORED_HTTP_PATHS: ReadonlySet<string> = new Set([
  '/api/health/live',
  '/api/health/ready',
]);

declare const __ORDERFLOW_BUILD_VERSION__: string | undefined;

/** Version baked in by the production build; falls back for test/dev runs. */
export function resolveBuildVersion(): string {
  return typeof __ORDERFLOW_BUILD_VERSION__ === 'string'
    ? __ORDERFLOW_BUILD_VERSION__
    : '0.0.0-dev';
}
