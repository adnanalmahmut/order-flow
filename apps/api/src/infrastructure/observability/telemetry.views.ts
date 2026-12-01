import type { Attributes } from '@opentelemetry/api';
import type { ExportResult } from '@opentelemetry/core';
import {
  AggregationTemporality,
  AggregationType,
  type IAttributesProcessor,
  InstrumentType,
  type PushMetricExporter,
  type ResourceMetrics,
  type ViewOptions,
} from '@opentelemetry/sdk-metrics';
import { attributeKind, conformValue } from './telemetry.sanitizer.js';

/**
 * Keeps only allowlisted keys AND only values that fit the key's declared
 * shape (telemetry.sanitizer). Library-produced values (routes, operation
 * names, error types) are validated, not just their keys.
 */
export function boundedAttributes(allowedKeys: string[]): IAttributesProcessor {
  const allowed = new Set(allowedKeys);
  return {
    process(incoming: Attributes): Attributes {
      const result: Attributes = {};
      for (const [key, value] of Object.entries(incoming)) {
        if (!allowed.has(key)) continue;
        const conformed = conformValue(attributeKind(key) ?? 'token', value);
        if (conformed !== undefined) result[key] = conformed;
      }
      return result;
    },
  };
}

/** Seconds; dense below 1 s where API latency objectives live. */
export const HTTP_DURATION_BUCKETS_SECONDS = [
  0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.15, 0.2, 0.25, 0.3, 0.4, 0.5, 0.75, 1,
  1.5, 2.5, 5, 10,
];

const HTTP_SERVER_ATTRIBUTES = [
  'http.request.method',
  'http.route',
  'http.response.status_code',
  'error.type',
];

const HTTP_CLIENT_ATTRIBUTES = [
  'http.request.method',
  'http.response.status_code',
  'server.address',
  'error.type',
];

/** Seconds; database and Redis operations are mostly sub-10 ms. */
export const DB_OPERATION_BUCKETS_SECONDS = [
  0.0005, 0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5,
];

const DB_OPERATION_ATTRIBUTES = [
  'db.system.name',
  'db.namespace',
  'db.operation.name',
  'db.collection.name',
  'db.response.status_code',
  'error.type',
  'orderflow.redis.role',
];

/**
 * Views pin instrumentation metrics to bounded attribute sets so a library
 * upgrade cannot silently introduce high-cardinality labels.
 */
export function createMetricViews(): ViewOptions[] {
  return [
    {
      instrumentName: 'db.client.operation.duration',
      attributesProcessors: [boundedAttributes(DB_OPERATION_ATTRIBUTES)],
      aggregation: {
        type: AggregationType.EXPLICIT_BUCKET_HISTOGRAM,
        options: { boundaries: DB_OPERATION_BUCKETS_SECONDS },
      },
    },
    {
      instrumentName: 'redis.client.*',
      attributesProcessors: [
        boundedAttributes([
          'db.system.name',
          'error.type',
          'orderflow.redis.role',
          'redis.client.connection.close.reason',
        ]),
      ],
    },
    {
      instrumentName: 'db.client.connection.*',
      attributesProcessors: [
        boundedAttributes([
          'db.system.name',
          'db.client.connection.state',
          'orderflow.redis.role',
        ]),
      ],
    },
    {
      instrumentName: 'http.server.request.duration',
      attributesProcessors: [boundedAttributes(HTTP_SERVER_ATTRIBUTES)],
      aggregation: {
        type: AggregationType.EXPLICIT_BUCKET_HISTOGRAM,
        options: { boundaries: HTTP_DURATION_BUCKETS_SECONDS },
      },
    },
    {
      instrumentName: 'http.client.request.duration',
      attributesProcessors: [boundedAttributes(HTTP_CLIENT_ATTRIBUTES)],
      aggregation: {
        type: AggregationType.EXPLICIT_BUCKET_HISTOGRAM,
        options: { boundaries: HTTP_DURATION_BUCKETS_SECONDS },
      },
    },
  ];
}

/**
 * Observable gauges use delta temporality so a series that is not observed in
 * a collection (failed or stale backlog observation) is omitted instead of
 * repeating its last value. Counters and histograms keep the exporter's
 * (cumulative) preference.
 */
export function selectTemporality(
  type: InstrumentType,
  fallback: (type: InstrumentType) => AggregationTemporality,
): AggregationTemporality {
  return type === InstrumentType.OBSERVABLE_GAUGE ||
    type === InstrumentType.GAUGE
    ? AggregationTemporality.DELTA
    : fallback(type);
}

export class GaugeDeltaMetricExporter implements PushMetricExporter {
  constructor(private readonly delegate: PushMetricExporter) {}

  export(
    metrics: ResourceMetrics,
    resultCallback: (result: ExportResult) => void,
  ): void {
    this.delegate.export(metrics, resultCallback);
  }

  forceFlush(): Promise<void> {
    return this.delegate.forceFlush();
  }

  shutdown(): Promise<void> {
    return this.delegate.shutdown();
  }

  selectAggregationTemporality(type: InstrumentType): AggregationTemporality {
    return selectTemporality(
      type,
      (t) =>
        this.delegate.selectAggregationTemporality?.(t) ??
        AggregationTemporality.CUMULATIVE,
    );
  }
}
