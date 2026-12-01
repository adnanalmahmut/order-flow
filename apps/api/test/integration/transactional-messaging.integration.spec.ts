import { randomUUID } from 'node:crypto';
import { getDrizzleToken } from '@nestjs/drizzle';
import { Test, type TestingModule } from '@nestjs/testing';
import { UnrecoverableError } from 'bullmq';
import { eq, sql } from 'drizzle-orm';
import { Redis } from 'ioredis';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Database } from '../../src/infrastructure/database/database.types.js';
import { QueueProducerService } from '../../src/infrastructure/queue/queue-producer.service.js';
import { QueueWorkerFactory } from '../../src/infrastructure/queue/queue-worker.factory.js';
import { COMMERCE_EVENTS_QUEUE } from '../../src/infrastructure/queue/queue.constants.js';
import { DeadLetterService } from '../../src/modules/messaging/dead-letter.service.js';
import { InboxService } from '../../src/modules/messaging/inbox.service.js';
import { MessagingRepository } from '../../src/modules/messaging/messaging.repository.js';
import {
  inboxMessages,
  outboxDeadLetterAudits,
  outboxDeliveries,
  outboxEvents,
} from '../../src/modules/messaging/messaging.tables.js';
import { OutboxRelayService } from '../../src/modules/messaging/outbox-relay.service.js';
import { OutboxService } from '../../src/modules/messaging/outbox.service.js';
import { WorkerModule } from '../../src/worker.module.js';

function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  label: string,
): Promise<T> {
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`Timed out waiting for ${label}`)),
        ms,
      );
      timer.unref?.();
    }),
  ]);
}

describe('Transactional outbox, inbox & recovery (PostgreSQL + Redis integration)', () => {
  const originalEnv = { ...process.env };
  const modules: TestingModule[] = [];

  async function bootWorkerApp(overrides: Record<string, string> = {}) {
    process.env = {
      ...originalEnv,
      QUEUE_PREFIX: `orderflow_msg_${randomUUID().slice(0, 8)}`,
      OUTBOX_MAX_PROCESS_ATTEMPTS: '3',
      ...overrides,
    };
    const mod = await Test.createTestingModule({
      imports: [WorkerModule],
    }).compile();
    await mod.init();
    modules.push(mod);
    const db = mod.get<Database>(getDrizzleToken());
    await db.execute(
      sql`TRUNCATE outbox_dead_letter_audits, inbox_messages, outbox_deliveries, outbox_events`,
    );
    return mod;
  }

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(async () => {
    while (modules.length > 0) {
      const mod = modules.pop();
      await mod?.close();
    }
    process.env = { ...originalEnv };
  });

  it('publishes events atomically with business changes and leaves zero events on transaction rollback', async () => {
    const mod = await bootWorkerApp();
    const db = mod.get<Database>(getDrizzleToken());
    const outbox = mod.get(OutboxService);
    const repo = mod.get(MessagingRepository);

    const rolledBackCheckoutId = randomUUID();
    await expect(
      repo.transactionWithRetry(async (tx) => {
        await outbox.publishInTx(tx, {
          eventType: 'checkout.cancelled.v1',
          aggregateType: 'checkout',
          aggregateId: rolledBackCheckoutId,
          payload: {
            checkoutId: rolledBackCheckoutId,
            customerUserId: 'user-1',
            cancelledAt: new Date().toISOString(),
          },
        });
        throw new Error('simulated business rollback');
      }),
    ).rejects.toThrow('simulated business rollback');

    const rolledBackEvents = await db
      .select()
      .from(outboxEvents)
      .where(eq(outboxEvents.aggregateId, rolledBackCheckoutId));
    expect(rolledBackEvents).toEqual([]);

    const committedCheckoutId = randomUUID();
    const published = await repo.transactionWithRetry((tx) =>
      outbox.publishInTx(tx, {
        eventType: 'checkout.cancelled.v1',
        aggregateType: 'checkout',
        aggregateId: committedCheckoutId,
        payload: {
          checkoutId: committedCheckoutId,
          customerUserId: 'user-1',
          cancelledAt: new Date().toISOString(),
        },
      }),
    );
    expect(published.deliveries).toHaveLength(1);
    expect(published.deliveries[0]!.state).toBe('pending');
  });

  it('enforces single execution on concurrent/duplicate deliveries, rolls back failed consumer effects + inbox, and handles stale fences', async () => {
    const mod = await bootWorkerApp();
    const db = mod.get<Database>(getDrizzleToken());
    const outbox = mod.get(OutboxService);
    const inbox = mod.get(InboxService);
    const repo = mod.get(MessagingRepository);

    const checkoutId = randomUUID();
    const { event, deliveries } = await repo.transactionWithRetry((tx) =>
      outbox.publishInTx(tx, {
        eventType: 'checkout.cancelled.v1',
        aggregateType: 'checkout',
        aggregateId: checkoutId,
        payload: {
          checkoutId,
          customerUserId: 'user-dup',
          cancelledAt: new Date().toISOString(),
        },
      }),
    );
    const deliveryId = deliveries[0]!.id;

    // 1. Stale generation is fenced safely without executing handler.
    let staleRan = false;
    const staleResult = await inbox.executeTransactionalConsumer(
      deliveryId,
      999,
      'payments.checkout_lifecycle',
      async () => {
        staleRan = true;
      },
    );
    expect(staleResult).toEqual({ status: 'stale' });
    expect(staleRan).toBe(false);

    // 2. Consumer failure rolls back both business write and inbox entry.
    await db.execute(
      sql`CREATE TEMP TABLE IF NOT EXISTS msg_effect_probe (id uuid primary key)`,
    );
    await expect(
      inbox.executeTransactionalConsumer(
        deliveryId,
        1,
        'payments.checkout_lifecycle',
        async ({ tx }) => {
          await tx.execute(
            sql`INSERT INTO msg_effect_probe(id) VALUES (${checkoutId})`,
          );
          throw new Error('consumer_boom');
        },
      ),
    ).rejects.toThrow('consumer_boom');

    const inboxAfterFail = await db
      .select()
      .from(inboxMessages)
      .where(eq(inboxMessages.eventId, event.id));
    expect(inboxAfterFail).toEqual([]);
    const deliveryAfterFail = await repo.readDeliveryById(db, deliveryId);
    expect(deliveryAfterFail?.state).toBe('pending');
    expect(deliveryAfterFail?.processAttempts).toBe(1);
    expect(deliveryAfterFail?.generation).toBe(2);

    // 3. Concurrent consumer calls on generation 2 execute side effect exactly once.
    let sideEffects = 0;
    const [r1, r2] = await Promise.all([
      inbox.executeTransactionalConsumer(
        deliveryId,
        2,
        'payments.checkout_lifecycle',
        async () => {
          sideEffects += 1;
        },
      ),
      inbox.executeTransactionalConsumer(
        deliveryId,
        2,
        'payments.checkout_lifecycle',
        async () => {
          sideEffects += 1;
        },
      ),
    ]);
    expect(sideEffects).toBe(1);
    expect([r1.status, r2.status].sort()).toEqual(['duplicate', 'processed']);

    // 4. Crash after commit before ack (redelivery after completion) is a safe duplicate no-op.
    const postCommitRedelivery = await inbox.executeTransactionalConsumer(
      deliveryId,
      2,
      'payments.checkout_lifecycle',
      async () => {
        sideEffects += 1;
      },
    );
    expect(postCommitRedelivery).toEqual({ status: 'duplicate' });
    expect(sideEffects).toBe(1);
  });

  it('survives Redis outage, crash before/after enqueue, Redis FLUSHDB loss, and retained terminal BullMQ job IDs', async () => {
    const mod = await bootWorkerApp();
    const db = mod.get<Database>(getDrizzleToken());
    const outbox = mod.get(OutboxService);
    const relay = mod.get(OutboxRelayService);
    const inbox = mod.get(InboxService);
    const repo = mod.get(MessagingRepository);
    const producer = mod.get(QueueProducerService);
    const workerFactory = mod.get(QueueWorkerFactory);

    const checkoutId = randomUUID();
    const { deliveries } = await repo.transactionWithRetry((tx) =>
      outbox.publishInTx(tx, {
        eventType: 'checkout.expired.v1',
        aggregateType: 'checkout',
        aggregateId: checkoutId,
        payload: {
          checkoutId,
          customerUserId: 'user-redis-outage',
          expiredAt: new Date().toISOString(),
        },
      }),
    );
    const deliveryId = deliveries[0]!.id;

    // 1. Redis outage during enqueue leaves delivery durably pending.
    const enqueueSpy = vi
      .spyOn(producer, 'enqueue')
      .mockRejectedValue(new Error('ECONNREFUSED'));
    const outageBatch = await relay.relayDueBatch();
    enqueueSpy.mockRestore();
    expect(outageBatch).toEqual({ claimed: 1, dispatched: 0, failed: 1 });

    const afterOutage = await repo.readDeliveryById(db, deliveryId);
    expect(afterOutage?.state).toBe('pending');
    expect(afterOutage?.dispatchAttempts).toBe(1);
    expect(afterOutage?.lastErrorCode).toBe('QUEUE_DISPATCH_FAILED');

    // Make immediately due and test relay crash after enqueue before Tx B (or lease expiry).
    await db
      .update(outboxDeliveries)
      .set({ nextAttemptAt: new Date(Date.now() - 1_000) })
      .where(eq(outboxDeliveries.id, deliveryId));
    const markSpy = vi
      .spyOn(repo, 'markDeliveryDispatchedCas')
      .mockRejectedValueOnce(new Error('Simulated DB crash after enqueue'));
    await expect(relay.relayDueBatch()).rejects.toThrow(
      'Simulated DB crash after enqueue',
    );
    markSpy.mockRestore();

    const stuckDispatching = await repo.readDeliveryById(db, deliveryId);
    expect(stuckDispatching?.state).toBe('dispatching');

    // Expire lease -> repair scanner resets to pending with incremented generation.
    await db
      .update(outboxDeliveries)
      .set({ leaseUntil: new Date(0) })
      .where(eq(outboxDeliveries.id, deliveryId));
    expect(await relay.repairStuckDeliveries()).toBe(1);

    // 2. Relay succeeds (generation 4) -> wipe Redis queue keys (FLUSHDB) -> repair reconstructs.
    const dispatchedBatch = await relay.relayDueBatch();
    expect(dispatchedBatch).toEqual({ claimed: 1, dispatched: 1, failed: 0 });
    const flushClient = new Redis(process.env.REDIS_URL!);
    try {
      await flushClient.flushdb();
    } finally {
      await flushClient.quit();
    }

    await db
      .update(outboxDeliveries)
      .set({ leaseUntil: new Date(0) })
      .where(eq(outboxDeliveries.id, deliveryId));
    expect(await relay.repairStuckDeliveries()).toBe(1);

    // 3. Retained terminal BullMQ job for older generation does not block recovery of bumped generation.
    let processedCount = 0;
    let resolveDone!: () => void;
    const donePromise = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    const worker = workerFactory.createWorker(
      COMMERCE_EVENTS_QUEUE,
      async (jobData) => {
        const res = await inbox.executeTransactionalConsumer(
          jobData.deliveryId,
          jobData.generation,
          'payments.checkout_lifecycle',
          async () => {
            processedCount += 1;
          },
        );
        if (res.status === 'processed') {
          resolveDone();
        }
      },
    );
    await worker.waitUntilReady();

    try {
      await relay.relayDueBatch();
      await withTimeout(
        donePromise,
        10_000,
        'reconstructed delivery processed',
      );
      expect(processedCount).toBe(1);
      const completed = await repo.readDeliveryById(db, deliveryId);
      expect(completed?.state).toBe('completed');
    } finally {
      await worker.close();
    }
  });

  it('dead-letters exhausted deliveries and replays safely by exact ID with audit record and Inbox protection', async () => {
    const mod = await bootWorkerApp({ OUTBOX_MAX_PROCESS_ATTEMPTS: '2' });
    const db = mod.get<Database>(getDrizzleToken());
    const outbox = mod.get(OutboxService);
    const inbox = mod.get(InboxService);
    const dlq = mod.get(DeadLetterService);
    const repo = mod.get(MessagingRepository);

    const checkoutId = randomUUID();
    const { deliveries } = await repo.transactionWithRetry((tx) =>
      outbox.publishInTx(tx, {
        eventType: 'checkout.cancelled.v1',
        aggregateType: 'checkout',
        aggregateId: checkoutId,
        payload: {
          checkoutId,
          customerUserId: 'user-dlq',
          cancelledAt: new Date().toISOString(),
        },
      }),
    );
    const deliveryId = deliveries[0]!.id;

    // Attempt 1 -> pending (gen 2)
    await expect(
      inbox.executeTransactionalConsumer(
        deliveryId,
        1,
        'payments.checkout_lifecycle',
        async () => {
          throw new Error('transient_1');
        },
      ),
    ).rejects.toThrow('transient_1');

    // Attempt 2 -> dead_lettered
    await expect(
      inbox.executeTransactionalConsumer(
        deliveryId,
        2,
        'payments.checkout_lifecycle',
        async () => {
          throw new Error('transient_2');
        },
      ),
    ).rejects.toThrow(UnrecoverableError);

    const deadList = await dlq.listDeadLetters();
    expect(deadList.some((d) => d.deliveryId === deliveryId)).toBe(true);

    // Replay by exact ID with explicit reason & actor.
    const replayed = await dlq.replayDeadLetterById({
      deliveryId,
      actor: 'ops-engineer',
      reason: 'Transient downstream outage resolved',
    });
    expect(replayed.delivery.state).toBe('pending');
    expect(replayed.delivery.generation).toBe(3);

    const audits = await db
      .select()
      .from(outboxDeadLetterAudits)
      .where(eq(outboxDeadLetterAudits.deliveryId, deliveryId));
    expect(audits).toHaveLength(1);
    expect(audits[0]!.actor).toBe('ops-engineer');

    let handlerExecutions = 0;
    const processed = await inbox.executeTransactionalConsumer(
      deliveryId,
      3,
      'payments.checkout_lifecycle',
      async () => {
        handlerExecutions += 1;
      },
    );
    expect(processed).toEqual({ status: 'processed' });
    expect(handlerExecutions).toBe(1);
  });
});
