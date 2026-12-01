import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { PinoLogger } from 'nestjs-pino';
import { queueConfig } from '../../config/index.js';
import { QueueProducerService } from '../../infrastructure/queue/queue-producer.service.js';
import {
  CHECKOUT_PROCESSING_QUEUE,
  COMMERCE_EVENTS_QUEUE,
} from '../../infrastructure/queue/queue.constants.js';
import { buildDeterministicJobId } from '../../infrastructure/queue/queue.contracts.js';
import {
  type ClaimedOutboxDelivery,
  MessagingRepository,
} from './messaging.repository.js';

/**
 * Transport dispatch retries are durable and unbounded in count with bounded
 * exponential backoff + jitter so transient Redis outages never silently
 * abandon outbox deliveries.
 */
export function computeDispatchBackoffMs(
  dispatchAttempts: number,
  random = Math.random,
): number {
  const exponent = Math.min(Math.max(dispatchAttempts - 1, 0), 7);
  const base = Math.min(500 * 2 ** exponent, 60_000);
  const factor = 0.75 + random() * 0.25;
  return Math.max(1, Math.round(base * factor));
}

@Injectable()
export class OutboxRelayService {
  private readonly relayOwnerId = `relay:${randomUUID()}`;

  constructor(
    @Inject(queueConfig.KEY)
    private readonly config: ConfigType<typeof queueConfig>,
    private readonly repository: MessagingRepository,
    private readonly queueProducer: QueueProducerService,
    private readonly logger: PinoLogger,
  ) {
    this.logger.setContext(OutboxRelayService.name);
  }

  async relayDueBatch(
    maxBatch = this.config.outbox.relayBatchSize,
  ): Promise<{ claimed: number; dispatched: number; failed: number }> {
    const claimedItems = await this.repository.transactionWithRetry((tx) =>
      this.repository.claimDueDeliveries(
        tx,
        maxBatch,
        this.relayOwnerId,
        this.config.outbox.leaseMs,
      ),
    );

    if (claimedItems.length === 0) {
      return { claimed: 0, dispatched: 0, failed: 0 };
    }

    let dispatched = 0;
    let failed = 0;

    for (const item of claimedItems) {
      const ok = await this.dispatchSingle(item);
      if (ok) {
        dispatched += 1;
      } else {
        failed += 1;
      }
    }

    return { claimed: claimedItems.length, dispatched, failed };
  }

  private async dispatchSingle(item: ClaimedOutboxDelivery): Promise<boolean> {
    const { delivery, event } = item;
    const jobId = buildDeterministicJobId(
      'del',
      delivery.id,
      `g${delivery.generation}`,
    );

    try {
      const dbNowBefore = await this.repository.readDatabaseTime(
        this.repository.executor,
      );
      const delayMs = Math.max(
        0,
        delivery.availableAt.getTime() - dbNowBefore.getTime(),
      );

      if (delivery.queueName === CHECKOUT_PROCESSING_QUEUE) {
        await this.queueProducer.enqueue(
          CHECKOUT_PROCESSING_QUEUE,
          event.eventType,
          {
            schemaVersion: 1,
            deliveryId: delivery.id,
            eventId: event.id,
            checkoutId: event.aggregateId,
            generation: delivery.generation,
          },
          { jobId, delayMs, attempts: 1 },
        );
      } else if (delivery.queueName === COMMERCE_EVENTS_QUEUE) {
        await this.queueProducer.enqueue(
          COMMERCE_EVENTS_QUEUE,
          event.eventType,
          {
            schemaVersion: 1,
            deliveryId: delivery.id,
            eventId: event.id,
            eventType: event.eventType,
            aggregateId: event.aggregateId,
            generation: delivery.generation,
          },
          { jobId, delayMs, attempts: 1 },
        );
      } else {
        throw new Error(`Unsupported outbox queue: ${delivery.queueName}`);
      }
    } catch (error) {
      await this.repository.transactionWithRetry(async (tx) => {
        const dbNow = await this.repository.readDatabaseTime(tx);
        const nextAttemptAt = new Date(
          dbNow.getTime() + computeDispatchBackoffMs(delivery.dispatchAttempts),
        );
        await this.repository.rescheduleDispatchFailureCas(
          tx,
          delivery.id,
          delivery.generation,
          nextAttemptAt,
          'QUEUE_DISPATCH_FAILED',
          dbNow,
        );
      });

      this.logger.warn(
        {
          event: 'outbox_delivery_dispatch_failed',
          deliveryId: delivery.id,
          eventId: event.id,
          consumer: delivery.consumer,
          generation: delivery.generation,
          reason: error instanceof Error ? error.name : 'unknown_error',
        },
        'Failed to enqueue outbox delivery; left durably pending',
      );
      return false;
    }

    await this.repository.transactionWithRetry(async (tx) => {
      const dbNow = await this.repository.readDatabaseTime(tx);
      const leaseUntil = new Date(
        Math.max(dbNow.getTime(), delivery.availableAt.getTime()) +
          this.config.outbox.dispatchedTimeoutMs,
      );
      await this.repository.markDeliveryDispatchedCas(
        tx,
        delivery.id,
        delivery.generation,
        leaseUntil,
        dbNow,
      );
    });

    this.logger.debug(
      {
        event: 'outbox_delivery_dispatched',
        deliveryId: delivery.id,
        eventId: event.id,
        consumer: delivery.consumer,
        generation: delivery.generation,
        queue: delivery.queueName,
      },
      'Dispatched outbox delivery',
    );
    return true;
  }

  async repairStuckDeliveries(
    maxBatch = this.config.outbox.relayBatchSize,
  ): Promise<number> {
    const repaired = await this.repository.transactionWithRetry((tx) =>
      this.repository.repairExpiredLeases(tx, maxBatch),
    );
    if (repaired > 0) {
      this.logger.warn(
        { event: 'outbox_deliveries_repaired', count: repaired },
        'Recovered expired outbox delivery leases back to pending',
      );
    }
    return repaired;
  }
}
