import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { APP_FILTER } from '@nestjs/core';
import { DrizzleModule } from '@nestjs/drizzle';
import { drizzle } from 'drizzle-orm/node-postgres';
import type { Pool } from 'pg';

import { AppController } from './app.controller.js';
import { AppService } from './app.service.js';
import { AllExceptionsFilter } from './common/filters/all-exceptions.filter.js';
import { configurations } from './config/index.js';
import { POSTGRES_POOL } from './infrastructure/database/database.constants.js';
import { DatabaseModule } from './infrastructure/database/database.module.js';
import { appRelations } from './infrastructure/database/schema/index.js';
import { LoggingModule } from './infrastructure/logging/logging.module.js';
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
    ProblemsModule,
  ],
  controllers: [AppController],
  providers: [
    AppService,
    {
      provide: APP_FILTER,
      useClass: AllExceptionsFilter,
    },
  ],
})
export class AppModule {}
