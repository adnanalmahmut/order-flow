import {
  Body,
  Controller,
  Get,
  HttpCode,
  Post,
  Req,
  SerializeOptions,
  Version,
} from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AllowAnonymous } from '@thallesp/nestjs-better-auth';
import type { Request } from 'express';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { httpConfig, throttlingConfig } from '../../src/config/index.js';
import { createTestApp } from '../support/create-test-app.js';

const CreateProbeSchema = z.strictObject({
  email: z.email(),
  quantity: z.coerce.number().int().min(1),
});

const ProbeResponseSchema = z.object({
  id: z.string(),
  email: z.email(),
  quantity: z.number(),
});

@AllowAnonymous()
@Controller('http-probe')
class HttpProbeController {
  @Get()
  v1Read() {
    return { version: 'v1' };
  }

  @Get('client-ip')
  clientIp(@Req() req: Request) {
    return { ip: req.ip, secure: req.secure };
  }

  @Version('2')
  @Get()
  v2Read() {
    return { version: 'v2' };
  }

  @Post()
  @HttpCode(200)
  @SerializeOptions({ schema: ProbeResponseSchema })
  create(
    @Body({ schema: CreateProbeSchema })
    body: z.infer<typeof CreateProbeSchema>,
  ) {
    return {
      id: 'probe-1',
      email: body.email,
      quantity: body.quantity,
      internalSecret: 'must-be-stripped',
    };
  }
}

describe('HTTP Foundation (E2E)', () => {
  let app: NestExpressApplication;
  let closeApp: () => Promise<void>;
  const trustedOrigin = 'http://localhost:3000';
  const untrustedOrigin = 'https://untrusted.example.test';

  beforeAll(async () => {
    const context = await createTestApp({
      options: { disableLogger: true },
      extraControllers: [HttpProbeController],
    });
    app = context.app;
    closeApp = context.close;
  });

  afterAll(async () => {
    if (closeApp) {
      await closeApp();
    }
  });

  describe('API Versioning & Global Prefix', () => {
    it('routes default version under /api/v1 and explicit version under /api/v2', async () => {
      const v1 = await request(app.getHttpServer())
        .get('/api/v1/http-probe')
        .expect(200);
      expect(v1.body).toEqual({ version: 'v1' });

      const v2 = await request(app.getHttpServer())
        .get('/api/v2/http-probe')
        .expect(200);
      expect(v2.body).toEqual({ version: 'v2' });

      await request(app.getHttpServer()).get('/http-probe').expect(404);
    });
  });

  describe('Validation & Serialization', () => {
    it('validates, transforms input, and strips undisclosed fields on output', async () => {
      const response = await request(app.getHttpServer())
        .post('/api/v1/http-probe')
        .send({ email: 'buyer@example.test', quantity: '3' })
        .expect(200);

      expect(response.body).toEqual({
        id: 'probe-1',
        email: 'buyer@example.test',
        quantity: 3,
      });
      expect(response.body).not.toHaveProperty('internalSecret');
    });

    it('rejects invalid input and unknown fields with structured ValidationException', async () => {
      const response = await request(app.getHttpServer())
        .post('/api/v1/http-probe')
        .send({ email: 'bad-email', quantity: 0, extraField: 'nope' })
        .expect(400);

      expect(response.body.code).toBe('VALIDATION_ERROR');
      expect(response.body.errors).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: 'email',
            code: 'invalid_email',
          }),
          expect.objectContaining({
            path: 'quantity',
            code: 'too_small',
          }),
          expect.objectContaining({
            path: 'extraField',
            code: 'unknown_field',
          }),
        ]),
      );
    });
  });

  describe('Security Headers, CORS & CSRF', () => {
    it('applies Helmet security headers', async () => {
      const response = await request(app.getHttpServer())
        .get('/api/v1/http-probe')
        .expect(200);

      expect(response.headers['content-security-policy']).toBeDefined();
      expect(response.headers['x-content-type-options']).toBe('nosniff');
    });

    it('enforces CSRF for untrusted browser mutations and allows trusted origin', async () => {
      await request(app.getHttpServer())
        .post('/api/v1/http-probe')
        .set('Origin', untrustedOrigin)
        .set('Sec-Fetch-Site', 'cross-site')
        .send({ email: 'buyer@example.test', quantity: 1 })
        .expect(403);

      const response = await request(app.getHttpServer())
        .post('/api/v1/http-probe')
        .set('Origin', trustedOrigin)
        .set('Sec-Fetch-Site', 'cross-site')
        .send({ email: 'buyer@example.test', quantity: 1 })
        .expect(200);

      expect(response.headers['access-control-allow-origin']).toBe(
        trustedOrigin,
      );
      expect(response.headers['access-control-allow-credentials']).toBe('true');
    });

    it('uses the socket address and scheme for untrusted proxy peers', async () => {
      const context = await createTestApp({
        options: { disableLogger: true },
        extraControllers: [HttpProbeController],
        customizeBuilder: (builder) =>
          builder
            .overrideProvider(httpConfig.KEY)
            .useValue({ ...httpConfig(), trustProxy: ['192.0.2.2'] }),
      });

      try {
        const response = await request(context.app.getHttpServer())
          .get('/api/v1/http-probe/client-ip')
          .set('X-Forwarded-For', '203.0.113.10')
          .set('X-Forwarded-Proto', 'https')
          .expect(200);
        expect(response.body.ip).not.toBe('203.0.113.10');
        expect(response.body.secure).toBe(false);
      } finally {
        await context.close();
      }
    });

    it('uses the nearest client address and scheme from the trusted proxy for throttling', async () => {
      const context = await createTestApp({
        options: { disableLogger: true },
        extraControllers: [HttpProbeController],
        customizeBuilder: (builder) =>
          builder
            .overrideProvider(httpConfig.KEY)
            .useValue({ ...httpConfig(), trustProxy: ['127.0.0.1', '::1'] })
            .overrideProvider(throttlingConfig.KEY)
            .useValue({ ...throttlingConfig(), limit: 1 }),
      });

      try {
        const probe = (ip: string) =>
          request(context.app.getHttpServer())
            .get('/api/v1/http-probe/client-ip')
            .set('X-Forwarded-For', ip)
            .set('X-Forwarded-Proto', 'https');
        const response = await probe('192.0.2.1, 203.0.113.10').expect(200);
        expect(response.body).toEqual({ ip: '203.0.113.10', secure: true });
        await probe('192.0.2.2, 203.0.113.10').expect(429);
        await probe('192.0.2.2, 203.0.113.11').expect(200);
      } finally {
        await context.close();
      }
    });
  });
});
