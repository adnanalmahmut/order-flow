import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { DrizzleModule } from '@nestjs/drizzle';
import type { Pool } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import {
  RUNTIME_PROCESS_ROLE,
  type RuntimeProcessRole,
} from './common/runtime/runtime-role.js';
import { configurations } from './config/index.js';
import { appRelations } from './database.schema.js';
import { POSTGRES_POOL } from './infrastructure/database/database.constants.js';
import { DatabaseModule } from './infrastructure/database/database.module.js';
import { LoggingModule } from './infrastructure/logging/logging.module.js';
import { TelemetryModule } from './infrastructure/observability/telemetry.module.js';
import { QueueModule } from './infrastructure/queue/queue.module.js';
import { CheckoutCoreModule } from './modules/checkout/checkout.module.js';
import { InventoryCoreModule } from './modules/inventory/inventory.module.js';
import { MessagingModule } from './modules/messaging/messaging.module.js';
import { OrdersCoreModule } from './modules/orders/orders.module.js';
import { PaymentsCoreModule } from './modules/payments/payments.module.js';
import { WorkerConsumersService } from './worker-consumers.service.js';
import { WorkerRuntimeService } from './worker-runtime.service.js';
import { WorkerTelemetryService } from './worker-telemetry.service.js';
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
    DatabaseModule.forRole('worker'),
    DrizzleModule.forRootAsync({
      imports: [DatabaseModule.forRole('worker')],
      inject: [POSTGRES_POOL],
      useFactory: (pool: Pool) => ({
        db: drizzle({
          client: pool,
          relations: appRelations,
        }),
        autoCloseConnection: false,
      }),
    }),
    QueueModule,
    MessagingModule,
    InventoryCoreModule,
    OrdersCoreModule,
    CheckoutCoreModule,
    PaymentsCoreModule,
  ],
  providers: [
    {
      provide: RUNTIME_PROCESS_ROLE,
      useValue: 'worker' satisfies RuntimeProcessRole,
    },
    WorkerRuntimeService,
    WorkerConsumersService,
    WorkerTelemetryService,
  ],
})
export class WorkerModule {}
