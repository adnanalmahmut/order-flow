import { RedisToken } from '@nestjs-redis/client';
import { Controller, Get } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Throttle } from '@nestjs/throttler';
import { AllowAnonymous } from '@thallesp/nestjs-better-auth';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { POSTGRES_POOL } from '../../src/infrastructure/database/database.constants.js';
import { createTestApp } from '../support/create-test-app.js';

@AllowAnonymous()
@Controller('throttle-probe')
class ThrottleProbeController {
  @Throttle({ default: { limit: 2, ttl: 60_000 } })
  @Get()
  ping() {
    return { ok: true };
  }

  @Throttle({ default: { limit: 2, ttl: 60_000 } })
  @Get('distributed')
  distributed() {
    return { ok: true };
  }
}

describe('Health & Rate Limiting (E2E)', () => {
  let app: NestExpressApplication;
  let closeApp: () => Promise<void>;

  beforeAll(async () => {
    const testContext = await createTestApp({
      options: { disableLogger: true },
      extraControllers: [ThrottleProbeController],
    });
    app = testContext.app;
    closeApp = testContext.close;
  });

  afterAll(async () => {
    if (closeApp) {
      await closeApp();
    }
  });

  describe('GET /api/health/live', () => {
    it('returns 200 OK with runtime diagnostics and x-request-id', async () => {
      const response = await request(app.getHttpServer())
        .get('/api/health/live')
        .expect(200);

      expect(response.headers['x-request-id']).toBeDefined();
      expect(response.headers['content-type']).toMatch(/application\/json/);
      expect(response.body).toMatchObject({
        status: 'ok',
        service: expect.any(String),
        environment: expect.any(String),
      });
      expect(typeof response.body.uptime).toBe('number');
      expect(response.body.uptime).toBeGreaterThan(0);
      expect(Date.parse(response.body.timestamp)).not.toBeNaN();
    });
  });

  describe('GET /api/health/ready (Healthy State)', () => {
    it('returns 200 OK when PostgreSQL and Redis are operational', async () => {
      const response = await request(app.getHttpServer())
        .get('/api/health/ready')
        .expect(200);

      expect(response.body).toMatchObject({
        status: 'ok',
        service: expect.any(String),
        environment: expect.any(String),
        checks: {
          redis: 'ok',
          database: 'ok',
        },
      });
      expect(Date.parse(response.body.timestamp)).not.toBeNaN();
    });
  });

  describe('Rate Limiting', () => {
    it('enforces ThrottlerGuard with 429 Problem Details while skipping /api/health/live', async () => {
      await request(app.getHttpServer())
        .get('/api/v1/throttle-probe')
        .expect(200);
      await request(app.getHttpServer())
        .get('/api/v1/throttle-probe')
        .expect(200);

      const throttled = await request(app.getHttpServer())
        .get('/api/v1/throttle-probe')
        .expect(429);

      expect(throttled.headers['content-type']).toMatch(
        /application\/problem\+json/,
      );
      expect(throttled.body).toMatchObject({
        status: 429,
        code: 'TOO_MANY_REQUESTS',
      });

      await request(app.getHttpServer()).get('/api/health/live').expect(200);
    });

    it('shares global throttle counters across separate API instances via Redis', async () => {
      const peer = await createTestApp({
        options: { disableLogger: true },
        extraControllers: [ThrottleProbeController],
      });

      try {
        await request(app.getHttpServer())
          .get('/api/v1/throttle-probe/distributed')
          .expect(200);
        await request(app.getHttpServer())
          .get('/api/v1/throttle-probe/distributed')
          .expect(200);

        const blockedOnPeer = await request(peer.app.getHttpServer())
          .get('/api/v1/throttle-probe/distributed')
          .expect(429);

        expect(blockedOnPeer.body).toMatchObject({
          status: 429,
          code: 'TOO_MANY_REQUESTS',
        });
      } finally {
        await peer.close();
      }
    });
  });

  describe('GET /api/health/ready (Unhealthy / Degradation)', () => {
    let failingApp: NestExpressApplication;
    let closeFailingApp: () => Promise<void>;

    beforeAll(async () => {
      const failingPostgresPool = {
        query: vi.fn().mockRejectedValue(new Error('Database connection lost')),
        on: vi.fn(),
        off: vi.fn(),
        end: vi.fn().mockResolvedValue(undefined),
      };

      const failingTestContext = await createTestApp({
        options: { disableLogger: true },
        customizeBuilder: (builder) =>
          builder.overrideProvider(POSTGRES_POOL).useValue(failingPostgresPool),
      });

      failingApp = failingTestContext.app;
      closeFailingApp = failingTestContext.close;
    });

    afterAll(async () => {
      if (closeFailingApp) {
        await closeFailingApp();
      }
    });

    it('returns 503 with RFC 9457 Problem Details when database fails', async () => {
      const response = await request(failingApp.getHttpServer())
        .get('/api/health/ready')
        .expect(503);

      expect(response.headers['content-type']).toMatch(
        /application\/problem\+json/,
      );
      expect(response.body).toMatchObject({
        status: 503,
        title: 'Service Unavailable',
        code: 'SERVICE_UNAVAILABLE',
        requestId: expect.any(String),
      });
    });

    it('returns 503 with RFC 9457 Problem Details when Redis fails', async () => {
      const failingRedis = {
        ping: vi.fn().mockRejectedValue(new Error('Redis connection lost')),
        eval: vi.fn().mockResolvedValue([1, 60, 0, 0]),
        close: vi.fn().mockResolvedValue(undefined),
      };

      const context = await createTestApp({
        options: { disableLogger: true },
        customizeBuilder: (builder) =>
          builder.overrideProvider(RedisToken()).useValue(failingRedis),
      });

      try {
        const response = await request(context.app.getHttpServer())
          .get('/api/health/ready')
          .expect(503);

        expect(response.headers['content-type']).toMatch(
          /application\/problem\+json/,
        );
        expect(response.body).toMatchObject({
          status: 503,
          title: 'Service Unavailable',
          code: 'SERVICE_UNAVAILABLE',
          requestId: expect.any(String),
        });
      } finally {
        await context.close();
      }
    });
  });
});
