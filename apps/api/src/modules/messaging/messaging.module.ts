import { Module } from '@nestjs/common';
import { QueueModule } from '../../infrastructure/queue/queue.module.js';
import { DeadLetterService } from './dead-letter.service.js';
import { InboxService } from './inbox.service.js';
import { MessagingFacade } from './messaging.facade.js';
import { MessagingRepository } from './messaging.repository.js';
import { OutboxRelayService } from './outbox-relay.service.js';
import { OutboxService } from './outbox.service.js';

@Module({
  imports: [QueueModule],
  providers: [
    MessagingRepository,
    OutboxService,
    OutboxRelayService,
    InboxService,
    DeadLetterService,
    MessagingFacade,
  ],
  exports: [
    MessagingFacade,
    MessagingRepository,
    OutboxService,
    OutboxRelayService,
    InboxService,
    DeadLetterService,
  ],
})
export class MessagingModule {}
