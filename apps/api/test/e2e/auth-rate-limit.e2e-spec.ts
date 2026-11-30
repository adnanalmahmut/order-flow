import { randomUUID } from 'node:crypto';
import { RedisToken } from '@nestjs-redis/client';
import type { ConfigType } from '@nestjs/config';
import type { RedisClientType } from 'redis';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { authConfig } from '../../src/config/index.js';
import { createAuthRateLimitStorage } from '../../src/infrastructure/authentication/auth-rate-limit.storage.js';
import { TRUSTED_ORIGIN } from '../support/auth-fixtures.js';
import {
  createTestApp,
  type TestAppContext,
} from '../support/create-test-app.js';

describe('Shared authentication rate limits (E2E)', () => {
  let first: TestAppContext;
  let second: TestAppContext;

  beforeAll(async () => {
    const create = () =>
      createTestApp({
        options: { disableLogger: true },
        customizeBuilder: (builder) =>
          builder.overrideProvider(authConfig.KEY).useFactory({
            factory: () =>
              ({
                ...authConfig(),
                rateLimitEnabled: true,
              }) satisfies ConfigType<typeof authConfig>,
          }),
      });
    first = await create();
    second = await create();
  });

  afterAll(async () => {
    await Promise.all([first?.close(), second?.close()]);
  });

  it('shares the sign-in limit between two application instances', async () => {
    for (let attempt = 0; attempt < 3; attempt++) {
      await request(first.app.getHttpServer())
        .post('/api/auth/sign-in/email')
        .set('Origin', TRUSTED_ORIGIN)
        .send({
          email: 'missing-rate-limit@example.com',
          password: 'invalid-password',
        })
        .expect(401);
    }

    const response = await request(second.app.getHttpServer())
      .post('/api/auth/sign-in/email')
      .set('Origin', TRUSTED_ORIGIN)
      .send({
        email: 'missing-rate-limit@example.com',
        password: 'invalid-password',
      })
      .expect(429);

    expect(Number(response.headers['x-retry-after'])).toBeGreaterThan(0);
  });

  it('allows exactly the configured number of simultaneous requests across storage instances', async () => {
    const redis = first.moduleRef.get<RedisClientType>(RedisToken());
    const otherRedis = second.moduleRef.get<RedisClientType>(RedisToken());
    const stores = [
      createAuthRateLimitStorage(redis),
      createAuthRateLimitStorage(otherRedis),
    ];
    const key = `concurrent-test:${randomUUID()}`;
    const results = await Promise.all(
      Array.from({ length: 25 }, (_, index) =>
        stores[index % 2]!.consume(key, { max: 5, window: 10 }),
      ),
    );
    expect(results.filter((result) => result.allowed)).toHaveLength(5);
    expect(results.filter((result) => !result.allowed)).toHaveLength(20);
    expect(await redis.ttl(`auth:rate-limit:${key}`)).toBeGreaterThan(0);
  });
});
