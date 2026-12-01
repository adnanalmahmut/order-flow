import { randomUUID } from 'node:crypto';
import {
  SPAN,
  withSpan,
} from '../../infrastructure/observability/telemetry.tracing.js';
import { Injectable } from '@nestjs/common';
import { PinoLogger } from 'nestjs-pino';
import { z } from 'zod';
import { MessagingRepository } from './messaging.repository.js';
import { Metrics } from '../../infrastructure/observability/telemetry.metrics.js';

const replayRequestSchema = z.object({
  deliveryId: z.uuid(),
  actor: z.string().trim().min(1).max(120),
  reason: z.string().trim().min(3).max(500),
});

@Injectable()
export class DeadLetterService {
  constructor(
    private readonly repository: MessagingRepository,
    private readonly logger: PinoLogger,
  ) {
    this.logger.setContext(DeadLetterService.name);
  }

  listDeadLetters(limit = 50) {
    return this.repository.listDeadLetters(this.repository.executor, limit);
  }

  async replayDeadLetterById(input: {
    deliveryId: string;
    actor: string;
    reason: string;
  }) {
    const validated = replayRequestSchema.parse(input);
    const result = await withSpan(
      SPAN.outboxReplay,
      async (span) => {
        const replayed = await this.repository.transactionWithRetry((tx) =>
          this.repository.replayDeadLetter(
            tx,
            randomUUID(),
            validated.deliveryId,
            validated.actor,
            validated.reason,
          ),
        );
        span.setAttribute(
          'orderflow.outbox.replay_outcome',
          replayed ? 'replayed' : 'not_found',
        );
        if (replayed) {
          Metrics.messagingEvent('replayed', replayed.delivery.consumer);
          span.setAttribute(
            'orderflow.outbox.generation',
            replayed.audit.newGeneration,
          );
        }
        return replayed;
      },
      { attributes: { 'orderflow.outbox.delivery_id': validated.deliveryId } },
    );

    if (!result) {
      throw new Error(
        `Dead-lettered delivery ${validated.deliveryId} was not found or is not dead_lettered`,
      );
    }

    this.logger.info(
      {
        event: 'outbox_delivery_replayed',
        deliveryId: result.delivery.id,
        eventId: result.delivery.eventId,
        consumer: result.delivery.consumer,
        previousGeneration: result.audit.previousGeneration,
        newGeneration: result.audit.newGeneration,
        actor: validated.actor,
      },
      'Replayed dead-lettered delivery',
    );

    return result;
  }
}
