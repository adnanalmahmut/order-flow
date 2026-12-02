import { randomUUID } from 'node:crypto';
import { metrics } from '@opentelemetry/api';
import {
  DataPointType,
  MeterProvider,
  MetricReader,
} from '@opentelemetry/sdk-metrics';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { CHECKOUT_PROCESSING_QUEUE } from '../../infrastructure/queue/queue.constants.js';
import { OutboxRelayService } from './outbox-relay.service.js';

class TestMetricReader extends MetricReader {
  protected onForceFlush() {
    return Promise.resolve();
  }
  protected onShutdown() {
    return Promise.resolve();
  }
}

function makeClaimedItem(
  id: string,
  generation = 2,
  overrides: Partial<{
    availableAt: Date;
    nextAttemptAt: Date;
    dispatchAttempts: number;
    processAttempts: number;
    lastErrorCode: string | null;
  }> = {},
) {
  const now = new Date('2026-12-02T12:00:00.000Z');
  return {
    delivery: {
      id,
      eventId: randomUUID(),
      consumer: 'checkout.expiration',
      queueName: CHECKOUT_PROCESSING_QUEUE,
      state: 'dispatching' as const,
      availableAt: overrides.availableAt ?? now,
      dispatchAttempts: overrides.dispatchAttempts ?? 1,
      processAttempts: overrides.processAttempts ?? 0,
      leaseOwner: 'relay:test',
      leaseUntil: new Date(now.getTime() + 30_000),
      generation,
      nextAttemptAt: overrides.nextAttemptAt ?? now,
      lastErrorCode: overrides.lastErrorCode ?? null,
      lastDispatchedAt: null,
      completedAt: null,
      deadLetteredAt: null,
      createdAt: now,
      updatedAt: now,
    },
    event: {
      id: randomUUID(),
      eventType: 'checkout.created',
      aggregateType: 'checkout',
      aggregateId: randomUUID(),
      payload: { checkoutId: randomUUID() },
      correlationId: null,
      causationId: null,
      traceparent: null,
      tracestate: null,
      occurredAt: now,
    },
  };
}

describe('OutboxRelayService batching', () => {
  const queueCfg = {
    outbox: {
      relayBatchSize: 50,
      leaseMs: 30_000,
      dispatchedTimeoutMs: 60_000,
      relayIntervalMs: 500,
      repairIntervalMs: 15_000,
      maxProcessAttempts: 5,
    },
  } as never;

  const logger = {
    setContext: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
  } as never;

  it('commits multi-item batches through markDeliveriesDispatchedBatchCas in one transaction', async () => {
    const now = new Date('2026-12-02T12:00:00.000Z');
    const items = [
      makeClaimedItem(randomUUID()),
      makeClaimedItem(randomUUID()),
    ];
    const tx = {};
    const repo = {
      executor: {},
      transactionWithRetry: vi.fn(
        async (work: (t: unknown) => Promise<unknown>) => work(tx),
      ),
      claimDueDeliveries: vi.fn().mockResolvedValue(items),
      readDatabaseTime: vi.fn().mockResolvedValue(now),
      markDeliveryDispatchedCas: vi.fn(),
      markDeliveriesDispatchedBatchCas: vi
        .fn()
        .mockResolvedValue(items.map((i) => i.delivery.id)),
      rescheduleDispatchFailureCas: vi.fn(),
    };
    const producer = { enqueue: vi.fn().mockResolvedValue(undefined) };

    const relay = new OutboxRelayService(
      queueCfg,
      repo as never,
      producer as never,
      logger,
    );
    const res = await relay.relayDueBatch();

    expect(res).toEqual({ claimed: 2, dispatched: 2, failed: 0 });
    expect(producer.enqueue).toHaveBeenCalledTimes(2);
    expect(repo.markDeliveriesDispatchedBatchCas).toHaveBeenCalledTimes(1);
    expect(repo.markDeliveryDispatchedCas).not.toHaveBeenCalled();
    expect(repo.transactionWithRetry).toHaveBeenCalledTimes(2);
  });

  it('uses markDeliveryDispatchedCas for single-item batches and reschedules failed enqueues', async () => {
    const now = new Date('2026-12-02T12:00:00.000Z');
    const okItem = makeClaimedItem(randomUUID());
    const badItem = makeClaimedItem(randomUUID());
    const repo = {
      executor: {},
      transactionWithRetry: vi.fn(
        async (work: (t: unknown) => Promise<unknown>) => work({}),
      ),
      claimDueDeliveries: vi.fn().mockResolvedValue([okItem, badItem]),
      readDatabaseTime: vi.fn().mockResolvedValue(now),
      markDeliveryDispatchedCas: vi.fn().mockResolvedValue(true),
      markDeliveriesDispatchedBatchCas: vi.fn(),
      rescheduleDispatchFailureCas: vi.fn().mockResolvedValue(true),
    };
    const producer = {
      enqueue: vi
        .fn()
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(new Error('Redis down')),
    };

    const relay = new OutboxRelayService(
      queueCfg,
      repo as never,
      producer as never,
      logger,
    );
    const res = await relay.relayDueBatch();

    expect(res).toEqual({ claimed: 2, dispatched: 1, failed: 1 });
    expect(repo.rescheduleDispatchFailureCas).toHaveBeenCalledTimes(1);
    expect(repo.markDeliveryDispatchedCas).toHaveBeenCalledTimes(1);
    expect(repo.markDeliveriesDispatchedBatchCas).not.toHaveBeenCalled();
  });

  it('excludes future-scheduled and stale CAS deliveries from eligible dispatch latency and advances batch delay timestamps', async () => {
    const reader = new TestMetricReader();
    metrics.setGlobalMeterProvider(new MeterProvider({ readers: [reader] }));
    try {
      const now = new Date('2026-12-02T12:00:00.000Z');
      const eligibleItem = makeClaimedItem(randomUUID(), 2, {
        availableAt: new Date(now.getTime() - 250),
        dispatchAttempts: 1,
      });
      const futureItem = makeClaimedItem(randomUUID(), 2, {
        availableAt: new Date(now.getTime() + 60_000),
        dispatchAttempts: 1,
      });
      const recoveryItem = makeClaimedItem(randomUUID(), 3, {
        availableAt: new Date(now.getTime() - 10_000),
        nextAttemptAt: new Date(now.getTime() - 400),
        dispatchAttempts: 2,
        lastErrorCode: 'delivery_lease_expired',
      });
      const staleItem = makeClaimedItem(randomUUID(), 2, {
        availableAt: new Date(now.getTime() - 500),
        dispatchAttempts: 1,
      });

      const items = [eligibleItem, futureItem, recoveryItem, staleItem];
      const repo = {
        executor: {},
        transactionWithRetry: vi.fn(
          async (work: (t: unknown) => Promise<unknown>) => work({}),
        ),
        claimDueDeliveries: vi.fn().mockResolvedValue(items),
        readDatabaseTime: vi.fn().mockResolvedValue(now),
        markDeliveryDispatchedCas: vi.fn(),
        // staleItem lost the CAS race to a newer generation.
        markDeliveriesDispatchedBatchCas: vi
          .fn()
          .mockResolvedValue([
            eligibleItem.delivery.id,
            futureItem.delivery.id,
            recoveryItem.delivery.id,
          ]),
        rescheduleDispatchFailureCas: vi.fn(),
      };

      const observedDelays: number[] = [];
      const producer = {
        enqueue: vi.fn(
          async (_q, _name, _payload, opts: { delayMs?: number }) => {
            observedDelays.push(opts.delayMs ?? 0);
            await new Promise((r) => setTimeout(r, 15));
          },
        ),
      };

      const relay = new OutboxRelayService(
        queueCfg,
        repo as never,
        producer as never,
        logger,
      );
      const res = await relay.relayDueBatch();

      expect(res).toEqual({ claimed: 4, dispatched: 3, failed: 0 });
      // Future item was second in the batch after a >=15ms enqueue, so delayMs < 60_000.
      expect(observedDelays[1]!).toBeLessThan(60_000);
      expect(observedDelays[1]!).toBeGreaterThan(59_000);

      const { resourceMetrics } = await reader.collect();
      const metricList = resourceMetrics.scopeMetrics.flatMap((s) => s.metrics);
      const findHistogramCount = (name: string) =>
        metricList
          .find((m) => m.descriptor.name === name)
          ?.dataPoints.reduce(
            (acc, p) =>
              acc +
              (metricList.find((m) => m.descriptor.name === name)
                ?.dataPointType === DataPointType.HISTOGRAM
                ? (p.value as { count: number }).count
                : 0),
            0,
          ) ?? 0;

      // Only eligibleItem (not futureItem, recoveryItem, or staleItem) counted as eligible first dispatch.
      expect(findHistogramCount('orderflow.outbox.dispatch.latency')).toBe(1);
      expect(
        findHistogramCount('orderflow.outbox.dispatch_recovery.latency'),
      ).toBe(1);

      const earlyCounter = metricList
        .find((m) => m.descriptor.name === 'orderflow.outbox.early_dispatches')
        ?.dataPoints.reduce((acc, p) => acc + (p.value as number), 0);
      expect(earlyCounter).toBe(1);

      const messagingMetric = metricList.find(
        (m) => m.descriptor.name === 'orderflow.messaging.events',
      );
      const eventSum = (eventName: string) =>
        messagingMetric?.dataPoints
          .filter(
            (p) => p.attributes['orderflow.messaging.event'] === eventName,
          )
          .reduce((acc, p) => acc + (p.value as number), 0) ?? 0;
      expect(eventSum('enqueued')).toBe(4);
      expect(eventSum('dispatched')).toBe(3);
      expect(eventSum('stale')).toBe(1);
    } finally {
      metrics.disable();
    }
  });
});
