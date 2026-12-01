import {
  AggregationType,
  createAllowListAttributesProcessor,
  type ViewOptions,
} from '@opentelemetry/sdk-metrics';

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

/**
 * Views pin instrumentation metrics to bounded attribute sets so a library
 * upgrade cannot silently introduce high-cardinality labels.
 */
export function createMetricViews(): ViewOptions[] {
  return [
    {
      instrumentName: 'http.server.request.duration',
      attributesProcessors: [
        createAllowListAttributesProcessor(HTTP_SERVER_ATTRIBUTES),
      ],
      aggregation: {
        type: AggregationType.EXPLICIT_BUCKET_HISTOGRAM,
        options: { boundaries: HTTP_DURATION_BUCKETS_SECONDS },
      },
    },
    {
      instrumentName: 'http.client.request.duration',
      attributesProcessors: [
        createAllowListAttributesProcessor(HTTP_CLIENT_ATTRIBUTES),
      ],
      aggregation: {
        type: AggregationType.EXPLICIT_BUCKET_HISTOGRAM,
        options: { boundaries: HTTP_DURATION_BUCKETS_SECONDS },
      },
    },
  ];
}
