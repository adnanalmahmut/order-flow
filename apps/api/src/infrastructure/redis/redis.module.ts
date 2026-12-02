import { InjectRedis, RedisModule } from '@nestjs-redis/client';
import {
  Injectable,
  Module,
  type OnApplicationShutdown,
  type OnModuleInit,
} from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import type { RedisClientType } from 'redis';

import { redisConfig } from '../../config/index.js';
import { Metrics } from '../observability/telemetry.metrics.js';

const REDIS_CONNECT_TIMEOUT_MS = 2_000;
const REDIS_MAX_RECONNECT_DELAY_MS = 2_000;

@Injectable()
class RedisLifecycle implements OnModuleInit, OnApplicationShutdown {
  constructor(
    @InjectRedis()
    private readonly redis: RedisClientType,
  ) {}

  onModuleInit(): void {
    this.redis?.on?.('error', this.handleError);
  }

  onApplicationShutdown(): void {
    this.redis?.off?.('error', this.handleError);
  }

  private readonly handleError = (): void => {
    Metrics.redisConnectionError('application');
  };
}

const redisDynamicModule = RedisModule.forRootAsync({
  isGlobal: false,
  inject: [redisConfig.KEY],
  useFactory: (config: ConfigType<typeof redisConfig>) => ({
    options: {
      url: config.url,
      // Fail closed immediately when Redis is disconnected instead of queuing requests indefinitely.
      disableOfflineQueue: true,
      socket: {
        connectTimeout: REDIS_CONNECT_TIMEOUT_MS,
        reconnectStrategy: (retries: number) =>
          Math.min(200 * Math.max(1, retries), REDIS_MAX_RECONNECT_DELAY_MS),
      },
    },
  }),
});

@Module({
  imports: [redisDynamicModule],
  providers: [RedisLifecycle],
  exports: [redisDynamicModule],
})
export class RedisInfrastructureModule {}
