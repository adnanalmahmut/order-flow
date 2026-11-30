import { Module } from '@nestjs/common';
import { ConfigModule, type ConfigType } from '@nestjs/config';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { DrizzleModule } from '@nestjs/drizzle';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { drizzle } from 'drizzle-orm/node-postgres';
import type { Pool } from 'pg';

import { AppController } from './app.controller.js';
import { AppService } from './app.service.js';
import { AllExceptionsFilter } from './common/filters/all-exceptions.filter.js';
import { configurations, throttlingConfig } from './config/index.js';
import { POSTGRES_POOL } from './infrastructure/database/database.constants.js';
import { DatabaseModule } from './infrastructure/database/database.module.js';
import { appRelations } from './infrastructure/database/schema/index.js';
import { AuthenticationInfrastructureModule } from './infrastructure/authentication/authentication.module.js';
import { AuthorizationModule } from './infrastructure/authorization/authorization.module.js';
import { HealthModule } from './infrastructure/health/health.module.js';
import { LoggingModule } from './infrastructure/logging/logging.module.js';
import { RedisInfrastructureModule } from './infrastructure/redis/redis.module.js';
import { ProblemsModule } from './modules/problems/problems.module.js';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      cache: true,
      load: configurations,
      envFilePath: ['.env', 'apps/api/.env'],
    }),
    LoggingModule,
    RedisInfrastructureModule,
    DatabaseModule,
    DrizzleModule.forRootAsync({
      imports: [DatabaseModule],
      inject: [POSTGRES_POOL],
      useFactory: (pool: Pool) => ({
        db: drizzle({
          client: pool,
          relations: appRelations,
        }),
        autoCloseConnection: false,
      }),
    }),
    ThrottlerModule.forRootAsync({
      inject: [throttlingConfig.KEY],
      useFactory: (config: ConfigType<typeof throttlingConfig>) => ({
        throttlers: [
          {
            ttl: config.ttl,
            limit: config.limit,
          },
        ],
      }),
    }),
    AuthenticationInfrastructureModule,
    AuthorizationModule,
    HealthModule,
    ProblemsModule,
  ],
  controllers: [AppController],
  providers: [
    AppService,
    {
      provide: APP_FILTER,
      useClass: AllExceptionsFilter,
    },
    {
      provide: APP_GUARD,
      useClass: ThrottlerGuard,
    },
  ],
})
export class AppModule {}
