import { Module } from '@nestjs/common';
import { QueueProducerService } from './queue-producer.service.js';
import { QueueWorkerFactory } from './queue-worker.factory.js';

@Module({
  providers: [QueueProducerService, QueueWorkerFactory],
  exports: [QueueProducerService, QueueWorkerFactory],
})
export class QueueModule {}
