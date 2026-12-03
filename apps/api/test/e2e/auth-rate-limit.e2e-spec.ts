import { randomUUID } from 'node:crypto';
import { RedisToken } from '@nestjs-redis/client';
import type { ConfigType } from '@nestjs/config';
import type { RedisClientType } from 'redis';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { authConfig, httpConfig } from '../../src/config/index.js';
import { createAuthRateLimitStorage } from '../../src/infrastructure/authentication/auth-rate-limit.storage.js';
import { TRUSTED_ORIGIN } from '../support/auth-fixtures.js';
import {
  createTestApp,
  type TestAppContext,
} from '../support/create-test-app.js';

describe('Shared authentication rate limits (E2E)', () => {
  let first: TestAppContext;
  let second: TestAppContext;

  const create = (trustProxy: false | string[] = false) =>
    createTestApp({
      options: { disableLogger: true },
      customizeBuilder: (builder) =>
        builder
          .overrideProvider(authConfig.KEY)
          .useValue({
            ...authConfig(),
            rateLimitEnabled: true,
          } satisfies ConfigType<typeof authConfig>)
          .overrideProvider(httpConfig.KEY)
          .useValue({ ...httpConfig(), trustProxy }),
    });

  beforeAll(async () => {
    first = await create();
    second = await create();
  });

  afterAll(async () => {
    await Promise.all([first?.close(), second?.close()]);
  });

  it('shares the sign-in limit even when direct clients vary forwarding headers', async () => {
    for (let attempt = 0; attempt < 3; attempt++) {
      await request(first.app.getHttpServer())
        .post('/api/auth/sign-in/email')
        .set('Origin', TRUSTED_ORIGIN)
        .set('X-Forwarded-For', `203.0.113.${attempt + 1}`)
        .set('CF-Connecting-IP', `203.0.113.${attempt + 11}`)
        .set('X-OrderFlow-Auth-Client-IP', `203.0.113.${attempt + 21}`)
        .send({
          email: 'missing-rate-limit@example.com',
          password: 'invalid-password',
        })
        .expect(401);
    }

    const response = await request(second.app.getHttpServer())
      .post('/api/auth/sign-in/email')
      .set('Origin', TRUSTED_ORIGIN)
      .set('X-Forwarded-For', '203.0.113.4')
      .set('CF-Connecting-IP', '203.0.113.14')
      .set('X-OrderFlow-Auth-Client-IP', '203.0.113.24')
      .send({
        email: 'missing-rate-limit@example.com',
        password: 'invalid-password',
      })
      .expect(429);

    expect(Number(response.headers['x-retry-after'])).toBeGreaterThan(0);
  });

  it('uses separate sign-in limits for clients behind a trusted proxy', async () => {
    const context = await create(['127.0.0.1', '::1']);
    const signIn = (ip: string, spoofedIp: string) =>
      request(context.app.getHttpServer())
        .post('/api/auth/sign-in/email')
        .set('Origin', TRUSTED_ORIGIN)
        .set('X-Forwarded-For', ip)
        .set('X-OrderFlow-Auth-Client-IP', spoofedIp)
        .send({
          email: 'missing-proxied-rate-limit@example.com',
          password: 'invalid-password',
        });

    try {
      for (let attempt = 0; attempt < 3; attempt++) {
        await signIn('203.0.113.30', `192.0.2.${attempt + 1}`).expect(401);
      }
      await signIn('203.0.113.30', '192.0.2.4').expect(429);
      await signIn('203.0.113.31', '192.0.2.4').expect(401);
    } finally {
      await context.close();
    }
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
