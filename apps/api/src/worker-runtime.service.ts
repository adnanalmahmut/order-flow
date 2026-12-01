import {
  Inject,
  Injectable,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { PinoLogger } from 'nestjs-pino';
import type { Pool } from 'pg';
import { queueConfig } from './config/index.js';
import { POSTGRES_POOL } from './infrastructure/database/database.constants.js';
import { QueueProducerService } from './infrastructure/queue/queue-producer.service.js';

@Injectable()
export class WorkerRuntimeService
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  constructor(
    @Inject(POSTGRES_POOL)
    private readonly pool: Pool,
    @Inject(queueConfig.KEY)
    private readonly config: ConfigType<typeof queueConfig>,
    private readonly queueProducer: QueueProducerService,
    private readonly logger: PinoLogger,
  ) {
    this.logger.setContext(WorkerRuntimeService.name);
  }

  async onApplicationBootstrap(): Promise<void> {
    await this.pool.query('select 1');
    await this.queueProducer.ensureConnectedAndVerified();

    this.logger.info(
      {
        event: 'worker_runtime_started',
        queuePrefix: this.config.prefix,
        concurrency: this.config.concurrency,
        consumersEnabled: this.config.consumersEnabled,
      },
      'Worker runtime initialized',
    );
  }

  onApplicationShutdown(signal?: string): void {
    this.logger.info(
      {
        event: 'worker_runtime_stopping',
        signal: signal ?? null,
      },
      'Worker runtime shutting down',
    );
  }
}
