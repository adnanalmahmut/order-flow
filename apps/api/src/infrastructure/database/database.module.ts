import { type DynamicModule, Module } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { Pool, type PoolClient } from 'pg';

import type { RuntimeProcessRole } from '../../common/runtime/runtime-role.js';
import { databaseConfig } from '../../config/index.js';
import { Metrics } from '../observability/telemetry.metrics.js';
import { POSTGRES_POOL } from './database.constants.js';
import { DatabaseLifecycle } from './database.lifecycle.js';

function createPool(
  config: ConfigType<typeof databaseConfig>,
  role: RuntimeProcessRole,
): Pool {
  const poolSettings = role === 'worker' ? config.workerPool : config.pool;
  const pool = new Pool({
    connectionString: config.url,
    max: poolSettings.max,
    connectionTimeoutMillis: poolSettings.connectionTimeoutMillis,
    idleTimeoutMillis: poolSettings.idleTimeoutMillis,
    // Bound stalled/blackholed sockets while leaving ample room for slow batch queries.
    query_timeout: Math.max(poolSettings.connectionTimeoutMillis * 5, 15_000),
  });
  measureConnectionAcquisition(pool, role);
  return pool;
}

type ConnectCallback = (
  error: Error | undefined,
  client: PoolClient | undefined,
  release: (release?: unknown) => void,
) => void;

/**
 * Records connection acquisition time. `pool.query` and transactions both go
 * through `connect`, in callback and promise form; behavior is unchanged.
 */
function measureConnectionAcquisition(
  pool: Pool,
  role: RuntimeProcessRole,
): void {
  const connect = pool.connect.bind(pool) as (
    callback?: ConnectCallback,
  ) => Promise<PoolClient> | undefined;
  pool.connect = ((callback?: ConnectCallback) => {
    const started = performance.now();
    if (typeof callback === 'function') {
      return connect((error, client, release) => {
        Metrics.dbPoolAcquired(role, performance.now() - started, !!error);
        callback(error, client, release);
      });
    }
    return connect()!.then(
      (client) => {
        Metrics.dbPoolAcquired(role, performance.now() - started, false);
        return client;
      },
      (error: unknown) => {
        Metrics.dbPoolAcquired(role, performance.now() - started, true);
        throw error;
      },
    );
  }) as Pool['connect'];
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
