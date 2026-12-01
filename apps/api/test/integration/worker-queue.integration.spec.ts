import { randomUUID } from 'node:crypto';
import { ModulesContainer } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { QueueProducerService } from '../../src/infrastructure/queue/queue-producer.service.js';
import { QueueWorkerFactory } from '../../src/infrastructure/queue/queue-worker.factory.js';
import {
  CHECKOUT_PROCESSING_QUEUE,
  COMMERCE_EVENTS_QUEUE,
  PAYMENT_PROCESSING_QUEUE,
} from '../../src/infrastructure/queue/queue.constants.js';
import { buildDeterministicJobId } from '../../src/infrastructure/queue/queue.contracts.js';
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

describe('Worker runtime & BullMQ queue foundation (Redis/PostgreSQL integration)', () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  it('boots independent WorkerModule with zero HTTP controllers and shuts down gracefully', async () => {
    const prefix = `orderflow_wmod_${randomUUID().slice(0, 8)}`;
    process.env.QUEUE_PREFIX = prefix;
    process.env.WORKER_CONSUMERS_ENABLED = 'false';

    const app = await Test.createTestingModule({
      imports: [WorkerModule],
    }).compile();
    await app.init();

    try {
      const modulesContainer = app.get(ModulesContainer);
      const controllers = [...modulesContainer.values()].flatMap((m) => [
        ...m.controllers.keys(),
      ]);
      expect(controllers).toEqual([]);

      const producer = app.get(QueueProducerService);
      await expect(
        producer.ensureConnectedAndVerified(),
      ).resolves.toBeUndefined();
    } finally {
      await app.close();
    }
  });

  it('dispatches and consumes validated jobs across all three queues with prefix isolation', async () => {
    const prefixA = `orderflow_qa_${randomUUID().slice(0, 8)}`;
    const prefixB = `orderflow_qb_${randomUUID().slice(0, 8)}`;

    process.env.QUEUE_PREFIX = prefixA;
    const appA = await Test.createTestingModule({
      imports: [WorkerModule],
    }).compile();
    await appA.init();

    process.env.QUEUE_PREFIX = prefixB;
    const appB = await Test.createTestingModule({
      imports: [WorkerModule],
    }).compile();
    await appB.init();

    const receivedA: string[] = [];
    const receivedB: string[] = [];

    try {
      const producerA = appA.get(QueueProducerService);
      const factoryA = appA.get(QueueWorkerFactory);
      const factoryB = appB.get(QueueWorkerFactory);

      let resolveAllA!: () => void;
      const allADone = new Promise<void>((resolve) => {
        resolveAllA = resolve;
      });

      const w1 = factoryA.createWorker(COMMERCE_EVENTS_QUEUE, async (data) => {
        receivedA.push(`commerce:${data.deliveryId}`);
        if (receivedA.length === 3) resolveAllA();
      });
      const w2 = factoryA.createWorker(
        CHECKOUT_PROCESSING_QUEUE,
        async (data) => {
          receivedA.push(`checkout:${data.checkoutId}`);
          if (receivedA.length === 3) resolveAllA();
        },
      );
      const w3 = factoryA.createWorker(
        PAYMENT_PROCESSING_QUEUE,
        async (data) => {
          receivedA.push(`payment:${data.recordId}`);
          if (receivedA.length === 3) resolveAllA();
        },
      );
      const wB = factoryB.createWorker(COMMERCE_EVENTS_QUEUE, async (data) => {
        receivedB.push(data.deliveryId);
      });

      await Promise.all([
        w1.waitUntilReady(),
        w2.waitUntilReady(),
        w3.waitUntilReady(),
        wB.waitUntilReady(),
      ]);

      const d1 = randomUUID();
      const c1 = randomUUID();
      const p1 = randomUUID();

      await producerA.enqueue(
        COMMERCE_EVENTS_QUEUE,
        'checkout.cancelled.v1',
        {
          schemaVersion: 1,
          deliveryId: d1,
          eventId: randomUUID(),
          eventType: 'checkout.cancelled.v1',
          aggregateId: c1,
          generation: 1,
        },
        { jobId: buildDeterministicJobId('del', d1, 1) },
      );

      await producerA.enqueue(
        CHECKOUT_PROCESSING_QUEUE,
        'checkout.expire',
        {
          schemaVersion: 1,
          deliveryId: randomUUID(),
          eventId: randomUUID(),
          checkoutId: c1,
          generation: 1,
        },
        { jobId: buildDeterministicJobId('chk', c1, 1) },
      );

      await producerA.enqueue(
        PAYMENT_PROCESSING_QUEUE,
        'reconcile_payment',
        {
          schemaVersion: 1,
          workKind: 'reconcile_payment',
          recordId: p1,
          generation: 1,
        },
        { jobId: buildDeterministicJobId('pay', p1, 1) },
      );

      await withTimeout(allADone, 10_000, 'all 3 queues processed');
      expect(receivedA.sort()).toEqual(
        [`commerce:${d1}`, `checkout:${c1}`, `payment:${p1}`].sort(),
      );
      expect(receivedB).toEqual([]);
    } finally {
      await Promise.all([appA.close(), appB.close()]);
    }
  });

  it('retries transient errors with backoff, rejects invalid payloads immediately, recovers stalled jobs, and waits on graceful shutdown', async () => {
    const prefix = `orderflow_rec_${randomUUID().slice(0, 8)}`;
    process.env.QUEUE_PREFIX = prefix;
    process.env.QUEUE_ATTEMPTS = '3';
    process.env.QUEUE_BACKOFF_DELAY_MS = '100';
    process.env.QUEUE_BACKOFF_JITTER = '0';

    const app = await Test.createTestingModule({
      imports: [WorkerModule],
    }).compile();
    await app.init();

    const producer = app.get(QueueProducerService);
    const factory = app.get(QueueWorkerFactory);

    try {
      // 1. Finite retry then succeed + invalid payload unrecoverable failure.
      let transientCalls = 0;
      let resolveRetrySuccess!: () => void;
      const retrySuccess = new Promise<void>((resolve) => {
        resolveRetrySuccess = resolve;
      });

      const retryWorker = factory.createWorker(
        PAYMENT_PROCESSING_QUEUE,
        async () => {
          transientCalls += 1;
          if (transientCalls < 2) {
            throw new Error('transient redis/db blip');
          }
          resolveRetrySuccess();
        },
      );
      await retryWorker.waitUntilReady();

      await producer.enqueue(PAYMENT_PROCESSING_QUEUE, 'reconcile_payment', {
        schemaVersion: 1,
        workKind: 'reconcile_payment',
        recordId: randomUUID(),
        generation: 1,
      });

      await withTimeout(retrySuccess, 10_000, 'retry success');
      expect(transientCalls).toBe(2);

      // Enqueue malformed payload directly on underlying Queue to verify UnrecoverableError.
      const rawQueue = producer.getQueue(PAYMENT_PROCESSING_QUEUE);
      const badJob = await rawQueue.add(
        'bad_job',
        { unexpectedSecret: 'sk_test_leak' } as never,
        { attempts: 3 },
      );

      let failedState = '';
      for (let i = 0; i < 40; i++) {
        failedState = await rawQueue.getJobState(badJob.id!);
        if (failedState === 'failed') {
          const refreshed = await rawQueue.getJob(badJob.id!);
          expect(refreshed?.attemptsMade).toBe(1);
          expect(refreshed?.failedReason).toBe('INVALID_QUEUE_JOB_PAYLOAD');
          break;
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(failedState).toBe('failed');
      await retryWorker.close();

      // 2. Stalled-job recovery: worker 1 claims job, stalls (force close), worker 2 recovers it.
      let resolveStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        resolveStarted = resolve;
      });
      let resolveNeverFinish!: () => void;
      const neverFinish = new Promise<void>((resolve) => {
        resolveNeverFinish = resolve;
      });

      const stalledWorker1 = factory.createWorker(
        COMMERCE_EVENTS_QUEUE,
        async () => {
          resolveStarted();
          await neverFinish;
        },
        {
          lockDurationMs: 400,
          stalledIntervalMs: 250,
          maxStalledCount: 2,
          skipStalledCheck: true,
          skipLockRenewal: true,
        },
      );
      await stalledWorker1.waitUntilReady();

      const stallDeliveryId = randomUUID();
      await producer.enqueue(COMMERCE_EVENTS_QUEUE, 'checkout.expired.v1', {
        schemaVersion: 1,
        deliveryId: stallDeliveryId,
        eventId: randomUUID(),
        eventType: 'checkout.expired.v1',
        aggregateId: randomUUID(),
        generation: 1,
      });

      await withTimeout(started, 5_000, 'worker 1 claims job');
      await stalledWorker1.worker.close(true);
      resolveNeverFinish();

      let resolveRecovered!: () => void;
      const recovered = new Promise<void>((resolve) => {
        resolveRecovered = resolve;
      });
      const stalledWorker2 = factory.createWorker(
        COMMERCE_EVENTS_QUEUE,
        async (data) => {
          if (data.deliveryId === stallDeliveryId) {
            resolveRecovered();
          }
        },
        { lockDurationMs: 1_000, stalledIntervalMs: 250, maxStalledCount: 2 },
      );
      await stalledWorker2.waitUntilReady();
      await withTimeout(recovered, 10_000, 'worker 2 recovers stalled job');
      await stalledWorker2.close();

      // 3. Graceful shutdown waits for in-flight active job to finish.
      let activeStarted!: () => void;
      const activeStartedPromise = new Promise<void>((resolve) => {
        activeStarted = resolve;
      });
      let activeFinished = false;
      const shutdownWorker = factory.createWorker(
        CHECKOUT_PROCESSING_QUEUE,
        async () => {
          activeStarted();
          await new Promise((r) => setTimeout(r, 350));
          activeFinished = true;
        },
      );
      await shutdownWorker.waitUntilReady();

      await producer.enqueue(CHECKOUT_PROCESSING_QUEUE, 'checkout.expire', {
        schemaVersion: 1,
        deliveryId: randomUUID(),
        eventId: randomUUID(),
        checkoutId: randomUUID(),
        generation: 1,
      });

      await withTimeout(activeStartedPromise, 5_000, 'active job started');
      await shutdownWorker.close();
      expect(activeFinished).toBe(true);
    } finally {
      await app.close();
    }
  });
});
