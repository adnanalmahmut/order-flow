import { metrics } from '@opentelemetry/api';
import { MeterProvider, MetricReader } from '@opentelemetry/sdk-metrics';
import { afterEach, describe, expect, it } from 'vitest';
import { PinoLogger } from 'nestjs-pino';
import type { ConfigType } from '@nestjs/config';
import type { observabilityConfig, queueConfig } from './config/index.js';
import { TELEMETRY_RUNTIME_KEY } from './infrastructure/observability/telemetry.constants.js';
import type { QueueProducerService } from './infrastructure/queue/queue-producer.service.js';
import type { CheckoutFacade } from './modules/checkout/checkout.facade.js';
import type { MessagingFacade } from './modules/messaging/messaging.facade.js';
import type { PaymentsFacade } from './modules/payments/payments.facade.js';
import { WorkerTelemetryService } from './worker-telemetry.service.js';

class ManualMetricReader extends MetricReader {
  protected onForceFlush(): Promise<void> {
    return Promise.resolve();
  }
  protected onShutdown(): Promise<void> {
    return Promise.resolve();
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createHarness() {
  const reader = new ManualMetricReader();
  const provider = new MeterProvider({ readers: [reader] });
  metrics.setGlobalMeterProvider(provider);
  (globalThis as Record<symbol, unknown>)[TELEMETRY_RUNTIME_KEY] = {
    enabled: true,
    role: 'worker',
    serviceName: 'orderflow-worker',
    serviceInstanceId: 'unit',
    logSink: null,
    forceFlush: () => Promise.resolve(),
    shutdown: () => Promise.resolve(),
  };

  const outboxSnapshot = {
    counts: {
      due: 0,
      backoff: 0,
      scheduled: 0,
      in_flight: 0,
      lease_expired: 0,
      dead_lettered: 0,
    },
    oldestDueAgeSeconds: null,
    oldestOverdueDeliveryAgeSeconds: null,
    oldestExpiredLeaseAgeSeconds: null,
  };
  const paymentSnapshot = {
    operations: {
      pending: 0,
      in_flight: 0,
      review_required: 0,
      failed: 0,
    },
    providerEvents: { due: 0, in_flight: 0, exhausted: 0, failed: 0 },
    refunds: { requested: 0, processing: 0, failed: 0 },
    operationsOverdue: 0,
    oldestDueOperationAgeSeconds: null,
    providerEventsExhausted: 0,
    oldestDueProviderEventAgeSeconds: null,
    reviewRequired: 0,
    oldestUnresolvedRefundAgeSeconds: null,
  };

  let observeCheckout = () =>
    Promise.resolve({
      overdue: 0,
      oldestOverdueAgeSeconds: null as number | null,
    });
  let observeQueues = () =>
    Promise.resolve<Record<string, Record<string, number>>>({
      'checkout-processing': { waiting: 0, active: 0, delayed: 0, failed: 0 },
    });

  const obsCfg = {
    backlog: { observerEnabled: false, intervalMs: 60_000, countCap: 100 },
  } as unknown as ConfigType<typeof observabilityConfig>;
  const qCfg = {
    consumersEnabled: false,
    concurrency: 1,
  } as unknown as ConfigType<typeof queueConfig>;

  const logger = {
    setContext: () => undefined,
    warn: () => undefined,
  } as unknown as PinoLogger;

  const service = new WorkerTelemetryService(
    obsCfg,
    qCfg,
    {
      observeBacklog: () => Promise.resolve(outboxSnapshot),
    } as unknown as MessagingFacade,
    {
      observeExpirationBacklog: () => observeCheckout(),
    } as unknown as CheckoutFacade,
    {
      observeBacklog: () => Promise.resolve(paymentSnapshot),
      observeInvariantGuards: () => Promise.resolve({ duplicate_payment: 0 }),
    } as unknown as PaymentsFacade,
    {
      getDiagnosticsSummary: () => observeQueues(),
    } as unknown as QueueProducerService,
    logger,
  );
  service.onApplicationBootstrap();

  async function collectGauge(
    metricName: string,
    attrMatch: Record<string, string> = {},
  ): Promise<number[]> {
    const { resourceMetrics } = await reader.collect();
    const values: number[] = [];
    for (const scope of resourceMetrics.scopeMetrics) {
      for (const metric of scope.metrics) {
        if (metric.descriptor.name !== metricName) continue;
        for (const point of metric.dataPoints) {
          const attrs = point.attributes as Record<string, unknown>;
          if (Object.entries(attrMatch).every(([k, v]) => attrs[k] === v)) {
            values.push(point.value as number);
          }
        }
      }
    }
    return values;
  }

  async function cleanup() {
    await service.onApplicationShutdown();
    delete (globalThis as Record<symbol, unknown>)[TELEMETRY_RUNTIME_KEY];
    await provider.shutdown();
    metrics.disable();
  }

  return {
    service,
    setCheckoutObserver: (fn: typeof observeCheckout) => {
      observeCheckout = fn;
    },
    setQueueObserver: (fn: typeof observeQueues) => {
      observeQueues = fn;
    },
    collectGauge,
    cleanup,
  };
}

describe('WorkerTelemetryService', () => {
  let activeCleanup: (() => Promise<void>) | null = null;

  afterEach(async () => {
    await activeCleanup?.();
    activeCleanup = null;
  });

  it('ignores stale overlapping backlog and queue observations that finish out of order', async () => {
    const harness = createHarness();
    activeCleanup = harness.cleanup;

    const firstCheckout = deferred<{
      overdue: number;
      oldestOverdueAgeSeconds: number | null;
    }>();
    const secondCheckout = deferred<{
      overdue: number;
      oldestOverdueAgeSeconds: number | null;
    }>();
    const firstQueues = deferred<Record<string, Record<string, number>>>();
    const secondQueues = deferred<Record<string, Record<string, number>>>();

    let call = 0;
    harness.setCheckoutObserver(() =>
      ++call === 1 ? firstCheckout.promise : secondCheckout.promise,
    );
    let qCall = 0;
    harness.setQueueObserver(() =>
      ++qCall === 1 ? firstQueues.promise : secondQueues.promise,
    );

    const firstPass = harness.service.observeOnce();
    const secondPass = harness.service.observeOnce();

    // Newer pass finishes first with live overdue work.
    secondCheckout.resolve({ overdue: 2, oldestOverdueAgeSeconds: 90 });
    secondQueues.resolve({
      'checkout-processing': { waiting: 1, active: 0, delayed: 0, failed: 0 },
    });
    await secondPass;

    // Older slow pass finishes afterward with stale zeros: must not overwrite.
    firstCheckout.resolve({ overdue: 0, oldestOverdueAgeSeconds: null });
    firstQueues.resolve({
      'checkout-processing': { waiting: 9, active: 0, delayed: 0, failed: 0 },
    });
    await firstPass;

    expect(
      await harness.collectGauge('orderflow.checkout.expiration.overdue'),
    ).toEqual([2]);
    expect(
      await harness.collectGauge('orderflow.queue.jobs', {
        'messaging.destination.name': 'checkout-processing',
        'orderflow.queue.state': 'waiting',
      }),
    ).toEqual([1]);
  });

  it('does not let a stale failed observation clear a newer healthy snapshot', async () => {
    const harness = createHarness();
    activeCleanup = harness.cleanup;

    const firstCheckout = deferred<{
      overdue: number;
      oldestOverdueAgeSeconds: number | null;
    }>();
    const secondCheckout = deferred<{
      overdue: number;
      oldestOverdueAgeSeconds: number | null;
    }>();
    const firstQueues = deferred<Record<string, Record<string, number>>>();
    const secondQueues = deferred<Record<string, Record<string, number>>>();

    let call = 0;
    harness.setCheckoutObserver(() =>
      ++call === 1 ? firstCheckout.promise : secondCheckout.promise,
    );
    let qCall = 0;
    harness.setQueueObserver(() =>
      ++qCall === 1 ? firstQueues.promise : secondQueues.promise,
    );

    const firstPass = harness.service.observeOnce();
    const secondPass = harness.service.observeOnce();

    secondCheckout.resolve({ overdue: 1, oldestOverdueAgeSeconds: 30 });
    secondQueues.resolve({
      'checkout-processing': { waiting: 3, active: 0, delayed: 0, failed: 0 },
    });
    await secondPass;

    firstCheckout.reject(new Error('stale failure'));
    firstQueues.reject(new Error('stale redis timeout'));
    await firstPass;

    expect(
      await harness.collectGauge('orderflow.checkout.expiration.overdue'),
    ).toEqual([1]);
    expect(
      await harness.collectGauge('orderflow.queue.jobs', {
        'messaging.destination.name': 'checkout-processing',
        'orderflow.queue.state': 'waiting',
      }),
    ).toEqual([3]);
  });
});
