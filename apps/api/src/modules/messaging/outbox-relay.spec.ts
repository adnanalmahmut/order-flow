import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { CHECKOUT_PROCESSING_QUEUE } from '../../infrastructure/queue/queue.constants.js';
import { OutboxRelayService } from './outbox-relay.service.js';

function makeClaimedItem(id: string, generation = 2) {
  const now = new Date('2026-12-02T12:00:00.000Z');
  return {
    delivery: {
      id,
      eventId: randomUUID(),
      consumer: 'checkout.expiration',
      queueName: CHECKOUT_PROCESSING_QUEUE,
      state: 'dispatching' as const,
      availableAt: now,
      dispatchAttempts: 1,
      processAttempts: 0,
      leaseOwner: 'relay:test',
      leaseUntil: new Date(now.getTime() + 30_000),
      generation,
      nextAttemptAt: now,
      lastErrorCode: null,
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
});
