import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import type { DatabaseTransaction } from '../../infrastructure/database/database.types.js';
import { captureDurableTraceContext } from '../../infrastructure/observability/telemetry.tracing.js';
import {
  type DomainOutboxEvent,
  OUTBOX_EVENT_ROUTING,
  OUTBOX_PAYLOAD_SCHEMAS,
  type OutboxConsumer,
} from './messaging.contract.js';
import {
  MessagingRepository,
  type OutboxDeliveryRow,
  type OutboxEventRow,
} from './messaging.repository.js';

export interface PublishOutboxOptions {
  eventId?: string;
  occurredAt?: Date;
  availableAtByConsumer?: Partial<Record<OutboxConsumer, Date>>;
}

@Injectable()
export class OutboxService {
  constructor(private readonly repository: MessagingRepository) {}

  async publishInTx(
    tx: DatabaseTransaction,
    event: DomainOutboxEvent,
    options: PublishOutboxOptions = {},
  ): Promise<{ event: OutboxEventRow; deliveries: OutboxDeliveryRow[] }> {
    const schema = OUTBOX_PAYLOAD_SCHEMAS[event.eventType] as {
      parse: (value: unknown) => Record<string, unknown>;
    };
    const validatedPayload = schema.parse(event.payload);
    const dbNow =
      options.occurredAt ?? (await this.repository.readDatabaseTime(tx));
    const eventId = options.eventId ?? randomUUID();

    const routes = OUTBOX_EVENT_ROUTING[event.eventType];
    const deliveryInserts = routes.map((route) => {
      const availableAt =
        options.availableAtByConsumer?.[route.consumer] ?? dbNow;
      return {
        id: randomUUID(),
        eventId,
        consumer: route.consumer,
        queueName: route.queueName,
        state: 'pending' as const,
        availableAt,
        dispatchAttempts: 0,
        processAttempts: 0,
        leaseOwner: null,
        leaseUntil: null,
        generation: 1,
        nextAttemptAt: dbNow,
        lastErrorCode: null,
        lastDispatchedAt: null,
        completedAt: null,
        deadLetteredAt: null,
        createdAt: dbNow,
        updatedAt: dbNow,
      };
    });

    // Captured in the same business transaction as the event itself.
    const traceContext = captureDurableTraceContext();

    return this.repository.insertEventAndDeliveries(
      tx,
      {
        id: eventId,
        eventType: event.eventType,
        aggregateType: event.aggregateType,
        aggregateId: event.aggregateId,
        payload: validatedPayload,
        correlationId: event.correlationId ?? null,
        causationId: event.causationId ?? null,
        traceparent: traceContext.traceparent,
        tracestate: traceContext.tracestate,
        occurredAt: dbNow,
      },
      deliveryInserts,
    );
  }
}
