import {
  Inject,
  Injectable,
  OnApplicationShutdown,
  OnModuleInit,
} from '@nestjs/common';
import { PinoLogger } from 'nestjs-pino';
import type { Pool } from 'pg';

import { POSTGRES_POOL } from './database.constants.js';

@Injectable()
export class DatabaseLifecycle implements OnModuleInit, OnApplicationShutdown {
  constructor(
    @Inject(POSTGRES_POOL)
    private readonly pool: Pool,

    private readonly logger: PinoLogger,
  ) {
    this.logger.setContext(DatabaseLifecycle.name);
  }

  onModuleInit(): void {
    this.pool.on('error', this.handlePoolError);
  }

  async onApplicationShutdown(): Promise<void> {
    try {
      await this.pool.end();
    } finally {
      this.pool.off('error', this.handlePoolError);
    }
  }

  private readonly handlePoolError = (error: Error): void => {
    this.logger.error({ err: error }, 'Unexpected PostgreSQL pool error');
  };
}
