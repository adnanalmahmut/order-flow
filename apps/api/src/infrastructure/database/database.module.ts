import { type DynamicModule, Module } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { Pool } from 'pg';

import type { RuntimeProcessRole } from '../../common/runtime/runtime-role.js';
import { databaseConfig } from '../../config/index.js';
import { POSTGRES_POOL } from './database.constants.js';
import { DatabaseLifecycle } from './database.lifecycle.js';

function createPool(
  config: ConfigType<typeof databaseConfig>,
  role: RuntimeProcessRole,
): Pool {
  const poolSettings = role === 'worker' ? config.workerPool : config.pool;
  return new Pool({
    connectionString: config.url,
    max: poolSettings.max,
    connectionTimeoutMillis: poolSettings.connectionTimeoutMillis,
    idleTimeoutMillis: poolSettings.idleTimeoutMillis,
  });
}

@Module({
  providers: [
    {
      provide: POSTGRES_POOL,
      inject: [databaseConfig.KEY],
      useFactory: (config: ConfigType<typeof databaseConfig>): Pool =>
        createPool(config, 'api'),
    },
    DatabaseLifecycle,
  ],
  exports: [POSTGRES_POOL],
})
export class DatabaseModule {
  static forRole(role: RuntimeProcessRole): DynamicModule {
    return {
      module: DatabaseModule,
      providers: [
        {
          provide: POSTGRES_POOL,
          inject: [databaseConfig.KEY],
          useFactory: (config: ConfigType<typeof databaseConfig>): Pool =>
            createPool(config, role),
        },
        DatabaseLifecycle,
      ],
      exports: [POSTGRES_POOL],
    };
  }
}
