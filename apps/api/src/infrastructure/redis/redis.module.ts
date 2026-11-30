import { RedisModule } from '@nestjs-redis/client';
import { Module } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';

import { redisConfig } from '../../config/index.js';

const redisDynamicModule = RedisModule.forRootAsync({
  isGlobal: false,
  inject: [redisConfig.KEY],
  useFactory: (config: ConfigType<typeof redisConfig>) => ({
    options: {
      url: config.url,
    },
  }),
});

@Module({
  imports: [redisDynamicModule],
  exports: [redisDynamicModule],
})
export class RedisInfrastructureModule {}
