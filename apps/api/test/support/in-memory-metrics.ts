import { metrics } from '@opentelemetry/api';
import {
  AggregationTemporality,
  DataPointType,
  MeterProvider,
  MetricReader,
} from '@opentelemetry/sdk-metrics';
import { TELEMETRY_RUNTIME_KEY } from '../../src/infrastructure/observability/telemetry.constants.js';
import {
  createMetricViews,
  selectTemporality,
} from '../../src/infrastructure/observability/telemetry.views.js';

class ManualReader extends MetricReader {
  protected onForceFlush(): Promise<void> {
    return Promise.resolve();
  }
  protected onShutdown(): Promise<void> {
    return Promise.resolve();
  }
}

type Attrs = Record<string, string | number | boolean>;

function matches(actual: Attrs, expected: Attrs): boolean {
  return Object.entries(expected).every(([k, v]) => actual[k] === v);
}

/**
 * Registers a global MeterProvider with a manual reader (same views as
 * production) and marks telemetry enabled so runtime-gated collectors start.
 */
export function installInMemoryMetrics(
  options: { markEnabled?: boolean } = {},
) {
  const reader = new ManualReader({
    aggregationTemporalitySelector: (type) =>
      selectTemporality(type, () => AggregationTemporality.CUMULATIVE),
  });
  const provider = new MeterProvider({
    readers: [reader],
    views: createMetricViews(),
  });
  metrics.setGlobalMeterProvider(provider);
  const markEnabled = options.markEnabled ?? true;
  if (markEnabled) {
    (globalThis as Record<symbol, unknown>)[TELEMETRY_RUNTIME_KEY] = {
      enabled: true,
      role: 'worker',
      serviceName: 'orderflow-worker',
      serviceInstanceId: 'test',
      logSink: null,
      forceFlush: () => Promise.resolve(),
      shutdown: () => Promise.resolve(),
    };
  }

  async function points(name: string) {
    const { resourceMetrics } = await reader.collect();
    const result: Array<{ attributes: Attrs; value: number }> = [];
    for (const scope of resourceMetrics.scopeMetrics) {
      for (const metric of scope.metrics) {
        if (metric.descriptor.name !== name) continue;
        for (const point of metric.dataPoints) {
          const value =
            metric.dataPointType === DataPointType.HISTOGRAM
              ? (point.value as { count: number }).count
              : (point.value as number);
          result.push({ attributes: point.attributes as Attrs, value });
        }
      }
    }
    return result;
  }

  return {
    points,
    /** Sum of counter values (or histogram counts) matching the attributes. */
    async sum(name: string, attributes: Attrs = {}): Promise<number> {
      return (await points(name))
        .filter((p) => matches(p.attributes, attributes))
        .reduce((total, p) => total + p.value, 0);
    },
    /** Gauge values matching the attributes; empty when not observed. */
    async gauge(name: string, attributes: Attrs = {}): Promise<number[]> {
      return (await points(name))
        .filter((p) => matches(p.attributes, attributes))
        .map((p) => p.value);
    },
    async metricNames(): Promise<string[]> {
      const { resourceMetrics } = await reader.collect();
      return resourceMetrics.scopeMetrics.flatMap((s) =>
        s.metrics.map((m) => m.descriptor.name),
      );
    },
    async uninstall(): Promise<void> {
      if (markEnabled) {
        delete (globalThis as Record<symbol, unknown>)[TELEMETRY_RUNTIME_KEY];
      }
      await provider.shutdown();
      metrics.disable();
    },
  };
}
