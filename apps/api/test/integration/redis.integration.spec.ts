import { RedisToken } from '@nestjs-redis/client';
import { Test } from '@nestjs/testing';
import type { RedisClientType } from 'redis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { AppModule } from '../../src/app.module.js';

describe('Redis Infrastructure (Integration)', () => {
  let redis: RedisClientType;
  let closeModule: () => Promise<void>;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    redis = moduleRef.get<RedisClientType>(RedisToken());
    closeModule = async () => {
      await moduleRef.close();
    };
  });

  afterAll(async () => {
    if (closeModule) {
      await closeModule();
    }
  });

  it('connects to Redis and performs ping, set, get, and del', async () => {
    await expect(redis.ping()).resolves.toBe('PONG');

    await redis.set('integration:probe', 'ok', { EX: 10 });
    await expect(redis.get('integration:probe')).resolves.toBe('ok');
    await redis.del('integration:probe');
  });
});
