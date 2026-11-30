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

describe('App (E2E)', () => {
  let app: NestExpressApplication;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication<NestExpressApplication>();
    await app.init();
  });

  afterEach(() => vi.unstubAllEnvs());

  afterAll(async () => {
    if (app) {
      await app.close();
    }
  });

  it('GET / returns service status', async () => {
    const response = await request(app.getHttpServer()).get('/').expect(200);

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
