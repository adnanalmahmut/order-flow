import { randomUUID } from 'node:crypto';
import { metrics } from '@opentelemetry/api';
import {
  DataPointType,
  MeterProvider,
  MetricReader,
} from '@opentelemetry/sdk-metrics';
import { describe, expect, it, vi } from 'vitest';
import { CHECKOUT_PROCESSING_QUEUE } from '../../infrastructure/queue/queue.constants.js';
import { InboxService } from './inbox.service.js';

class TestMetricReader extends MetricReader {
  protected onForceFlush() {
    return Promise.resolve();
  }
  protected onShutdown() {
    return Promise.resolve();
  }
}

describe('InboxService end-to-end latency telemetry', () => {
  const queueCfg = {
    outbox: {
      maxProcessAttempts: 5,
    },
  } as never;

  const logger = {
    setContext: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
  } as never;

  it('records end-to-end latency only for immediate deliveries, not future-scheduled deliveries', async () => {
    const reader = new TestMetricReader();
    metrics.setGlobalMeterProvider(new MeterProvider({ readers: [reader] }));
    try {
      const occurredAt = new Date('2026-12-02T12:00:00.000Z');
      const dbNow = new Date('2026-12-02T12:00:01.200Z');

      const makeLocked = (availableAt: Date) => ({
        delivery: {
          id: randomUUID(),
          eventId: randomUUID(),
          consumer: 'payments.checkout_lifecycle' as const,
          queueName: CHECKOUT_PROCESSING_QUEUE,
          state: 'dispatched' as const,
          availableAt,
          dispatchAttempts: 1,
          processAttempts: 0,
          leaseOwner: null,
          leaseUntil: new Date(dbNow.getTime() + 30_000),
          generation: 2,
          nextAttemptAt: occurredAt,
          lastErrorCode: null,
          lastDispatchedAt: occurredAt,
          completedAt: null,
          deadLetteredAt: null,
          createdAt: occurredAt,
          updatedAt: occurredAt,
        },
        event: {
          id: randomUUID(),
          eventType: 'checkout.cancelled.v1',
          aggregateType: 'checkout',
          aggregateId: randomUUID(),
          payload: { checkoutId: randomUUID() },
          correlationId: null,
          causationId: null,
          traceparent: null,
          tracestate: null,
          occurredAt,
        },
      });

      const immediate = makeLocked(occurredAt);
      const futureScheduled = makeLocked(
        new Date(occurredAt.getTime() + 900_000),
      );

      const repo = {
        transactionWithRetry: vi.fn(
          async (work: (tx: unknown) => Promise<unknown>) => work({}),
        ),
        lockDeliveryWithEvent: vi
          .fn()
          .mockResolvedValueOnce(immediate)
          .mockResolvedValueOnce(futureScheduled),
        readDatabaseTime: vi.fn().mockResolvedValue(dbNow),
        hasInboxMessage: vi.fn().mockResolvedValue(false),
        tryInsertInbox: vi.fn().mockResolvedValue(true),
        markDeliveryCompletedCas: vi.fn().mockResolvedValue(true),
        rescheduleDeliveryCas: vi.fn(),
        recordProcessingFailureCas: vi.fn(),
      };

      const inbox = new InboxService(queueCfg, repo as never, logger);

      const res1 = await inbox.executeTransactionalConsumer(
        immediate.delivery.id,
        2,
        'payments.checkout_lifecycle',
        async () => ({ outcome: 'processed' }),
      );
      const res2 = await inbox.executeTransactionalConsumer(
        futureScheduled.delivery.id,
        2,
        'payments.checkout_lifecycle',
        async () => ({ outcome: 'processed' }),
      );

      expect(res1).toEqual({ status: 'processed' });
      expect(res2).toEqual({ status: 'processed' });

      const { resourceMetrics } = await reader.collect();
      const e2eMetric = resourceMetrics.scopeMetrics
        .flatMap((s) => s.metrics)
        .find(
          (m) => m.descriptor.name === 'orderflow.outbox.end_to_end.latency',
        );

      expect(e2eMetric?.dataPointType).toBe(DataPointType.HISTOGRAM);
      const totalCount =
        e2eMetric?.dataPoints.reduce(
          (acc, p) => acc + (p.value as { count: number }).count,
          0,
        ) ?? 0;
      expect(totalCount).toBe(1);
    } finally {
      metrics.disable();
    }
  });
});
