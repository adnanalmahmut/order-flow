import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestApp } from '../support/create-test-app.js';

describe('Problems & RFC 9457 Errors (E2E)', () => {
  let app: NestExpressApplication;
  let closeApp: () => Promise<void>;

  beforeAll(async () => {
    const context = await createTestApp({
      options: { disableLogger: true },
    });
    app = context.app;
    closeApp = context.close;
  });

  afterAll(async () => {
    if (closeApp) {
      await closeApp();
    }
  });

  it('GET /api/v1/problems returns HTML problem directory with request ID', async () => {
    const response = await request(app.getHttpServer())
      .get('/api/v1/problems')
      .expect(200);

    expect(response.headers['x-request-id']).toBeDefined();
    expect(response.headers['content-type']).toMatch(/text\/html/);
    expect(response.text).toContain('API Problem Directory');
    expect(response.text).toContain('validation-error');
  });

  it('GET /api/v1/problems/validation-error returns HTML and JSON', async () => {
    const htmlResponse = await request(app.getHttpServer())
      .get('/api/v1/problems/validation-error')
      .expect(200);

    expect(htmlResponse.headers['content-type']).toMatch(/text\/html/);
    expect(htmlResponse.text).toContain('Validation Error');

    const jsonResponse = await request(app.getHttpServer())
      .get('/api/v1/problems/validation-error')
      .set('Accept', 'application/json')
      .expect(200);

    expect(jsonResponse.headers['content-type']).toMatch(/application\/json/);
    expect(jsonResponse.body).toMatchObject({
      slug: 'validation-error',
      title: 'Validation Error',
      status: 400,
    });
  });

  it('returns RFC 9457 problem details and propagates x-request-id on unmatched routes', async () => {
    const response = await request(app.getHttpServer())
      .get('/api/v1/does-not-exist')
      .set('x-request-id', 'custom-trace-id-404')
      .expect(404);

    expect(response.headers['content-type']).toContain(
      'application/problem+json',
    );
    expect(response.headers['x-request-id']).toBe('custom-trace-id-404');
    expect(response.body).toMatchObject({
      type: 'about:blank',
      status: 404,
      code: 'NOT_FOUND',
      instance: '/api/v1/does-not-exist',
      requestId: 'custom-trace-id-404',
    });
  });
});
