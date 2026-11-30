import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { AppModule } from '../../src/app.module.js';
import { createTestApp } from '../support/create-test-app.js';

describe('App (E2E)', () => {
  let app: NestExpressApplication;
  let closeApp: () => Promise<void>;

  beforeAll(async () => {
    const context = await createTestApp({
      options: { disableLogger: true },
    });
    app = context.app;
    closeApp = context.close;
  });

  afterEach(() => vi.unstubAllEnvs());

  afterAll(async () => {
    if (closeApp) {
      await closeApp();
    }
  });

  it('GET /api/v1 returns service status', async () => {
    const response = await request(app.getHttpServer())
      .get('/api/v1')
      .expect(200);

    expect(response.body).toEqual({
      service: 'order-flow-api',
      status: 'ok',
    });
  });

  it('fails fast during bootstrap when required environment variables are invalid', async () => {
    vi.stubEnv('TRUSTED_ORIGINS', '');

    await expect(
      Test.createTestingModule({
        imports: [AppModule],
      }).compile(),
    ).rejects.toThrow();
  });
});
