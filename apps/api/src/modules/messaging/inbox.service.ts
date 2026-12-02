import { Inject, Injectable } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { UnrecoverableError } from 'bullmq';
import { PinoLogger } from 'nestjs-pino';
import { queueConfig } from '../../config/index.js';
import type { DatabaseTransaction } from '../../infrastructure/database/database.types.js';
import { afterCommit } from '../../infrastructure/database/transaction-retry.js';
import {
  SPAN,
  withSpan,
} from '../../infrastructure/observability/telemetry.tracing.js';
import type {
  ConsumerExecutionOutcome,
  OutboxConsumer,
} from './messaging.contract.js';
import {
  MessagingRepository,
  type OutboxDeliveryRow,
  type OutboxEventRow,
} from './messaging.repository.js';
import { Metrics } from '../../infrastructure/observability/telemetry.metrics.js';

export interface InboxHandlerContext {
  tx: DatabaseTransaction;
  event: OutboxEventRow;
  delivery: OutboxDeliveryRow;
  dbNow: Date;
}

export type InboxExecutionResult =
  | { status: 'processed' }
  | { status: 'duplicate' }
  | { status: 'stale' }
  | { status: 'rescheduled'; availableAt: Date };

class DuplicateInboxRollback extends Error {
  constructor() {
    super('DUPLICATE_INBOX_ROLLBACK');
  }
}

export function computeProcessBackoffMs(
  processAttempts: number,
  random = Math.random,
): number {
  const exponent = Math.min(Math.max(processAttempts - 1, 0), 8);
  const base = Math.min(1_000 * 2 ** exponent, 300_000);
  const factor = 0.75 + random() * 0.25;
  return Math.max(1, Math.round(base * factor));
}

@Injectable()
export class InboxService {
  constructor(
    @Inject(queueConfig.KEY)
    private readonly config: ConfigType<typeof queueConfig>,
    private readonly repository: MessagingRepository,
    private readonly logger: PinoLogger,
  ) {
    this.logger.setContext(InboxService.name);
  }

  executeTransactionalConsumer(
    deliveryId: string,
    expectedGeneration: number,
    consumer: OutboxConsumer,
    handler: (ctx: InboxHandlerContext) => Promise<ConsumerExecutionOutcome>,
  ): Promise<InboxExecutionResult> {
    return withSpan(
      SPAN.inboxProcess,
      async (span) => {
        const result = await this.executeConsumer(
          deliveryId,
          expectedGeneration,
          consumer,
          handler,
        );
        span.setAttribute('orderflow.inbox.outcome', result.status);
        Metrics.messagingEvent(result.status, consumer);
        return result;
      },
      {
        attributes: {
          'messaging.operation.type': 'process',
          'orderflow.outbox.consumer': consumer,
          'orderflow.outbox.generation': expectedGeneration,
          'orderflow.outbox.delivery_id': deliveryId,
        },
      },
    );
  }

  private async executeConsumer(
    deliveryId: string,
    expectedGeneration: number,
    consumer: OutboxConsumer,
    handler: (ctx: InboxHandlerContext) => Promise<ConsumerExecutionOutcome>,
  ): Promise<InboxExecutionResult> {
    try {
      return await this.repository.transactionWithRetry(async (tx) => {
        const locked = await this.repository.lockDeliveryWithEvent(
          tx,
          deliveryId,
        );
        if (!locked) {
          return { status: 'stale' as const };
        }

        const { delivery, event } = locked;
        if (delivery.consumer !== consumer) {
          return { status: 'stale' as const };
        }
        if (delivery.state === 'completed') {
          return { status: 'duplicate' as const };
        }
        if (
          delivery.state === 'dead_lettered' ||
          delivery.generation !== expectedGeneration
        ) {
          return { status: 'stale' as const };
        }

        const dbNow = await this.repository.readDatabaseTime(tx);
        const alreadyProcessed = await this.repository.hasInboxMessage(
          tx,
          consumer,
          event.id,
        );
        if (alreadyProcessed) {
          await this.repository.markDeliveryCompletedCas(
            tx,
            delivery.id,
            delivery.generation,
            dbNow,
          );
          return { status: 'duplicate' as const };
        }

        const outcome = await handler({ tx, event, delivery, dbNow });
        if (outcome && outcome.outcome === 'reschedule') {
          await this.repository.rescheduleDeliveryCas(
            tx,
            delivery.id,
            delivery.generation,
            outcome.availableAt,
            dbNow,
          );
          return {
            status: 'rescheduled' as const,
            availableAt: outcome.availableAt,
          };
        }

        const inserted = await this.repository.tryInsertInbox(
          tx,
          consumer,
          event.id,
          delivery.id,
          dbNow,
        );
        if (!inserted) {
          throw new DuplicateInboxRollback();
        }

        const completed = await this.repository.markDeliveryCompletedCas(
          tx,
          delivery.id,
          delivery.generation,
          dbNow,
        );
        if (!completed) {
          return { status: 'stale' as const };
        }
        if (delivery.availableAt.getTime() <= event.occurredAt.getTime()) {
          const e2eMs = Math.max(
            0,
            dbNow.getTime() - event.occurredAt.getTime(),
          );
          afterCommit(() => Metrics.outboxProcessedEndToEnd(consumer, e2eMs));
        }
        return { status: 'processed' as const };
      });
    } catch (error) {
      if (error instanceof DuplicateInboxRollback) {
        await this.repository.transactionWithRetry(async (tx) => {
          const dbNow = await this.repository.readDatabaseTime(tx);
          await this.repository.markDeliveryCompletedCas(
            tx,
            deliveryId,
            expectedGeneration,
            dbNow,
          );
        });
        return { status: 'duplicate' };
      }

      const errorCode =
        error instanceof Error && error.name ? error.name : 'CONSUMER_ERROR';
      const forceDeadLetter = error instanceof UnrecoverableError;

      const failureResult = await this.repository.transactionWithRetry((tx) =>
        this.repository.recordProcessingFailureCas(
          tx,
          deliveryId,
          expectedGeneration,
          this.config.outbox.maxProcessAttempts,
          (attempts, dbNow) =>
            new Date(dbNow.getTime() + computeProcessBackoffMs(attempts)),
          errorCode,
          forceDeadLetter,
        ),
      );

      Metrics.messagingEvent(
        failureResult.state === 'dead_lettered'
          ? 'dead_lettered'
          : 'retry_scheduled',
        consumer,
      );
      if (failureResult.state === 'dead_lettered') {
        this.logger.warn(
          {
            event: 'outbox_delivery_dead_lettered',
            deliveryId,
            consumer,
            generation: expectedGeneration,
            attempts: failureResult.attempts,
            errorCode,
          },
          'Outbox delivery moved to dead-letter state after exhausting retries',
        );
        throw new UnrecoverableError(errorCode);
      }

      this.logger.warn(
        {
          event: 'outbox_delivery_processing_failed',
          deliveryId,
          consumer,
          generation: expectedGeneration,
          attempts: failureResult.attempts,
          errorCode,
        },
        'Outbox delivery consumer failed; rolled back and scheduled retry',
      );
      throw error;
    }
  }
}
