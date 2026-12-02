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
import { type Link, SpanKind, SpanStatusCode } from '@opentelemetry/api';
import {
  restoreDurableTraceContext,
  SPAN,
  withSpan,
} from '../../infrastructure/observability/telemetry.tracing.js';
import {
  type ClaimedOutboxDelivery,
  MessagingRepository,
} from './messaging.repository.js';
import { afterCommit } from '../../infrastructure/database/transaction-retry.js';
import { Metrics } from '../../infrastructure/observability/telemetry.metrics.js';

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

    // Idle passes (nothing claimed) stay untraced; a pass with work gets one
    // relay span that each dispatch links to.
    return withSpan(
      SPAN.outboxRelay,
      async (relaySpan) => {
        const dbNowBefore = await this.repository.readDatabaseTime(
          this.repository.executor,
        );
        const relayLink = { context: relaySpan.spanContext() };
        const enqueued: ClaimedOutboxDelivery[] = [];
        let failed = 0;

        for (const item of claimedItems) {
          const ok = await this.enqueueSingleWithSpan(
            item,
            relayLink,
            dbNowBefore,
          );
          if (ok) {
            enqueued.push(item);
          } else {
            failed += 1;
          }
        }

        if (enqueued.length > 0) {
          await this.commitDispatchedBatch(enqueued);
        }

        const dispatched = enqueued.length;
        relaySpan.setAttributes({
          'orderflow.outbox.claimed': claimedItems.length,
          'orderflow.outbox.dispatched': dispatched,
          'orderflow.outbox.failed': failed,
        });
        return { claimed: claimedItems.length, dispatched, failed };
      },
      { attributes: { 'orderflow.worker.loop': 'outbox_relay' } },
    );
  }

  /**
   * Each dispatch continues the trace of the operation that published the
   * event, restored from PostgreSQL. Records without (or with invalid) stored
   * context start a new trace; dispatch behavior is identical either way.
   */
  private enqueueSingleWithSpan(
    item: ClaimedOutboxDelivery,
    relayLink: Link,
    dbNowBefore: Date,
  ): Promise<boolean> {
    const { delivery, event } = item;
    const restored = restoreDurableTraceContext(event);
    return withSpan(
      SPAN.outboxDispatch,
      async (span) => {
        const queued = await this.enqueueSingleOrReschedule(item, dbNowBefore);
        Metrics.messagingEvent(
          queued ? 'dispatched' : 'dispatch_failed',
          delivery.consumer,
        );
        span.setAttribute(
          'orderflow.outbox.dispatch_outcome',
          queued ? 'dispatched' : 'rescheduled',
        );
        if (!queued) {
          span.setStatus({
            code: SpanStatusCode.ERROR,
            message: 'QUEUE_DISPATCH_FAILED',
          });
          span.setAttribute('error.type', 'QUEUE_DISPATCH_FAILED');
        }
        return queued;
      },
      {
        kind: SpanKind.PRODUCER,
        parent: restored.context,
        links: [relayLink],
        attributes: {
          'messaging.system': 'bullmq',
          'messaging.operation.type': 'send',
          'messaging.destination.name': delivery.queueName,
          'orderflow.outbox.event_type': event.eventType,
          'orderflow.outbox.consumer': delivery.consumer,
          'orderflow.outbox.generation': delivery.generation,
          'orderflow.outbox.dispatch_attempt': delivery.dispatchAttempts,
          'orderflow.outbox.delivery_id': delivery.id,
          'orderflow.outbox.event_id': event.id,
          'orderflow.messaging.trace_context': restored.status,
        },
      },
    );
  }

  private async enqueueSingleOrReschedule(
    item: ClaimedOutboxDelivery,
    dbNowBefore: Date,
  ): Promise<boolean> {
    const { delivery, event } = item;
    const jobId = buildDeterministicJobId(
      'del',
      delivery.id,
      `g${delivery.generation}`,
    );

    try {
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
      return true;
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
  }

  private async commitDispatchedBatch(
    enqueued: readonly ClaimedOutboxDelivery[],
  ): Promise<void> {
    await this.repository.transactionWithRetry(async (tx) => {
      const dbNow = await this.repository.readDatabaseTime(tx);
      if (enqueued.length === 1) {
        const { delivery } = enqueued[0]!;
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
      } else {
        await this.repository.markDeliveriesDispatchedBatchCas(
          tx,
          enqueued.map(({ delivery }) => ({
            deliveryId: delivery.id,
            expectedGeneration: delivery.generation,
            leaseUntil: new Date(
              Math.max(dbNow.getTime(), delivery.availableAt.getTime()) +
                this.config.outbox.dispatchedTimeoutMs,
            ),
          })),
          dbNow,
        );
      }

      // First-attempt latency only: retries are reported by dispatch_failed
      // events, and future-scheduled deliveries are dispatched early (0).
      const latencies: number[] = [];
      for (const { delivery } of enqueued) {
        if (delivery.dispatchAttempts <= 1) {
          latencies.push(
            Math.max(0, dbNow.getTime() - delivery.availableAt.getTime()),
          );
        }
      }
      if (latencies.length > 0) {
        afterCommit(() => {
          for (const latencyMs of latencies) {
            Metrics.outboxDispatched(latencyMs);
          }
        });
      }
    });

    for (const { delivery, event } of enqueued) {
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
    }
  }

  async repairStuckDeliveries(
    maxBatch = this.config.outbox.relayBatchSize,
  ): Promise<number> {
    const repaired = await withSpan(
      SPAN.workerRepair,
      async (span) => {
        const count = await this.repository.transactionWithRetry((tx) =>
          this.repository.repairExpiredLeases(tx, maxBatch),
        );
        span.setAttribute('orderflow.worker.repaired', count);
        for (let i = 0; i < count; i++) Metrics.messagingEvent('repaired');
        return count;
      },
      { attributes: { 'orderflow.worker.loop': 'outbox_repair' } },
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
