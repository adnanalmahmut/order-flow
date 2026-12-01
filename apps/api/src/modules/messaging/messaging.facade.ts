import { Injectable } from '@nestjs/common';
import type { DatabaseTransaction } from '../../infrastructure/database/database.types.js';
import type {
  ConsumerExecutionOutcome,
  DomainOutboxEvent,
  OutboxConsumer,
} from './messaging.contract.js';
import { DeadLetterService } from './dead-letter.service.js';
import {
  InboxService,
  type InboxExecutionResult,
  type InboxHandlerContext,
} from './inbox.service.js';
import { MessagingRepository } from './messaging.repository.js';
import { OutboxRelayService } from './outbox-relay.service.js';
import { OutboxService, type PublishOutboxOptions } from './outbox.service.js';

@Injectable()
export class MessagingFacade {
  constructor(
    private readonly outbox: OutboxService,
    private readonly relay: OutboxRelayService,
    private readonly inbox: InboxService,
    private readonly deadLetters: DeadLetterService,
    private readonly repository: MessagingRepository,
  ) {}

  publishInTx(
    tx: DatabaseTransaction,
    event: DomainOutboxEvent,
    options?: PublishOutboxOptions,
  ) {
    return this.outbox.publishInTx(tx, event, options);
  }

  executeTransactionalConsumer(
    deliveryId: string,
    expectedGeneration: number,
    consumer: OutboxConsumer,
    handler: (ctx: InboxHandlerContext) => Promise<ConsumerExecutionOutcome>,
  ): Promise<InboxExecutionResult> {
    return this.inbox.executeTransactionalConsumer(
      deliveryId,
      expectedGeneration,
      consumer,
      handler,
    );
  }

  relayDueBatch(maxBatch?: number) {
    return this.relay.relayDueBatch(maxBatch);
  }

  repairStuckDeliveries(maxBatch?: number) {
    return this.relay.repairStuckDeliveries(maxBatch);
  }

  listDeadLetters(limit?: number) {
    return this.deadLetters.listDeadLetters(limit);
  }

  replayDeadLetterById(input: {
    deliveryId: string;
    actor: string;
    reason: string;
  }) {
    return this.deadLetters.replayDeadLetterById(input);
  }

  /** Read-only durable backlog snapshot for telemetry. */
  observeBacklog(cap: number) {
    return this.repository.observeBacklog(this.repository.executor, cap);
  }

  getDiagnosticsSummary() {
    return this.repository.getDiagnosticsSummary(this.repository.executor);
  }
}
