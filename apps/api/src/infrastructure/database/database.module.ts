import { Module } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { Pool } from 'pg';

import { databaseConfig } from '../../config/index.js';
import { POSTGRES_POOL } from './database.constants.js';
import { DatabaseLifecycle } from './database.lifecycle.js';

@Module({
  providers: [
    {
      provide: POSTGRES_POOL,
      inject: [databaseConfig.KEY],
      useFactory: (config: ConfigType<typeof databaseConfig>): Pool => {
        return new Pool({
          connectionString: config.url,
          max: config.pool.max,
          connectionTimeoutMillis: config.pool.connectionTimeoutMillis,
          idleTimeoutMillis: config.pool.idleTimeoutMillis,
        });
      },
    },
    DatabaseLifecycle,
  ],
  exports: [POSTGRES_POOL],
})
export class DatabaseModule {}
