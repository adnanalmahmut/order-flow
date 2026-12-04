import { Module } from '@nestjs/common';
import { ConfigModule, type ConfigType } from '@nestjs/config';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { DrizzleModule } from '@nestjs/drizzle';
import { RedisToken } from '@nestjs-redis/client';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { drizzle } from 'drizzle-orm/node-postgres';
import type { Pool } from 'pg';
import type { RedisClientType } from 'redis';

import { AppController } from './app.controller.js';
import { AppService } from './app.service.js';
import { AllExceptionsFilter } from './common/filters/all-exceptions.filter.js';
import {
  RUNTIME_PROCESS_ROLE,
  type RuntimeProcessRole,
} from './common/runtime/runtime-role.js';
import { configurations, throttlingConfig } from './config/index.js';
import { appRelations } from './database.schema.js';
import { AuthenticationInfrastructureModule } from './infrastructure/authentication/authentication.module.js';
import { AuthorizationModule } from './infrastructure/authorization/authorization.module.js';
import { POSTGRES_POOL } from './infrastructure/database/database.constants.js';
import { DatabaseModule } from './infrastructure/database/database.module.js';
import { HealthModule } from './infrastructure/health/health.module.js';
import { LoggingModule } from './infrastructure/logging/logging.module.js';
import { TelemetryModule } from './infrastructure/observability/telemetry.module.js';
import { QueueModule } from './infrastructure/queue/queue.module.js';
import { RedisInfrastructureModule } from './infrastructure/redis/redis.module.js';
import { RedisThrottlerStorage } from './infrastructure/throttling/redis-throttler.storage.js';
import { InventoryModule } from './modules/inventory/inventory.module.js';
import { CartModule } from './modules/cart/cart.module.js';
import { CatalogModule } from './modules/catalog/catalog.module.js';
import { CheckoutModule } from './modules/checkout/checkout.module.js';
import { MessagingModule } from './modules/messaging/messaging.module.js';
import { OnboardingModule } from './modules/onboarding/onboarding.module.js';
import { OrdersModule } from './modules/orders/orders.module.js';
import { PaymentsModule } from './modules/payments/payments.module.js';
import { ProblemsModule } from './modules/problems/problems.module.js';
import { envFileOptions } from './config/env-files.js';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      cache: true,
      load: configurations,
      ...envFileOptions(),
    }),
    LoggingModule,
    TelemetryModule,
    RedisInfrastructureModule,
    QueueModule,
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
      imports: [RedisInfrastructureModule],
      inject: [throttlingConfig.KEY, RedisToken()],
      useFactory: (
        config: ConfigType<typeof throttlingConfig>,
        redis: RedisClientType,
      ) => ({
        throttlers: [
          {
            ttl: config.ttl,
            limit: config.limit,
          },
        ],
        storage: new RedisThrottlerStorage(redis),
      }),
    }),
    AuthenticationInfrastructureModule,
    AuthorizationModule,
    HealthModule,
    ProblemsModule,
    MessagingModule,
    OnboardingModule,
    CatalogModule,
    CartModule,
    InventoryModule,
    OrdersModule,
    CheckoutModule,
    PaymentsModule,
  ],
  controllers: [AppController],
  providers: [
    AppService,
    {
      provide: RUNTIME_PROCESS_ROLE,
      useValue: 'api' satisfies RuntimeProcessRole,
    },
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
