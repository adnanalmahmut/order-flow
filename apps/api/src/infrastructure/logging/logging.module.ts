import { Module } from '@nestjs/common';
import { LoggerModule } from 'nestjs-pino';

import { appConfig, loggingConfig } from '../../config/index.js';
import { createLoggerOptions } from './logger-options.factory.js';

@Module({
  imports: [
    LoggerModule.forRootAsync({
      inject: [appConfig.KEY, loggingConfig.KEY],
      useFactory: createLoggerOptions,
    }),
  ],
})
export class LoggingModule {}
