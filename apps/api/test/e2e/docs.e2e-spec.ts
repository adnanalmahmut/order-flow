import type { NestExpressApplication } from '@nestjs/platform-express';
import { AuthService } from '@thallesp/nestjs-better-auth';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { AppAuth } from '../../src/infrastructure/authentication/auth.factory.js';
import { createTestApp } from '../support/create-test-app.js';

describe('OpenAPI documentation & Scalar UI (E2E)', () => {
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
    if (closeApp) await closeApp();
  });

  it.each(['/docs', '/docs/'])('serves Scalar at %s', async (path) => {
    const response = await request(app.getHttpServer()).get(path).expect(200);

    expect(response.headers['content-type']).toMatch(/text\/html/);
    expect(response.text).toContain('Scalar.createApiReference');
    expect(response.text).toContain('/docs-json');
    expect(response.text).toContain('/docs-auth-json');
  });

  it('serves only business operations and schemas in /docs-json', async () => {
    const response = await request(app.getHttpServer())
      .get('/docs-json')
      .expect(200);

    expect(response.headers['content-type']).toMatch(/application\/json/);
    expect(response.body.openapi).toBe('3.0.0');
    expect(response.body.info).toMatchObject({
      title: 'OrderFlow API',
      version: '1.0.0',
    });
    expect(response.body.paths).toHaveProperty('/api/v1');
    expect(response.body.paths).toHaveProperty('/api/health/live');
    expect(response.body.paths).toHaveProperty('/api/health/ready');
    expect(response.body.paths).toHaveProperty('/api/v1/problems');
    expect(response.body.paths).toHaveProperty('/api/v1/problems/{slug}');
    expect(
      response.body.paths['/api/v1'].get.responses['200'].content[
        'application/json'
      ].schema,
    ).toEqual({ $ref: '#/components/schemas/AppStatusResponseDto' });
    expect(
      response.body.paths['/api/v1/problems'].get.responses['200'].content,
    ).toEqual({
      'application/json': {
        schema: { $ref: '#/components/schemas/ProblemDirectoryResponseDto' },
      },
      'text/html': {
        schema: { type: 'string' },
      },
    });
    expect(
      response.body.paths['/api/v1/problems/{slug}'].get.responses['200']
        .content,
    ).toEqual({
      'application/json': {
        schema: { $ref: '#/components/schemas/ProblemDocDto' },
      },
      'text/html': {
        schema: { type: 'string' },
      },
    });
    expect(
      response.body.paths['/api/health/live'].get.responses,
    ).not.toHaveProperty('429');
    expect(
      response.body.paths['/api/health/ready'].get.responses,
    ).not.toHaveProperty('429');
    expect(response.body.paths['/api/v1'].get.responses).toHaveProperty('429');
    expect(
      response.body.paths['/api/v1/problems'].get.responses,
    ).toHaveProperty('429');
    expect(
      Object.keys(response.body.paths).some((path) =>
        path.startsWith('/api/auth'),
      ),
    ).toBe(false);
    expect(response.body.components.schemas).toHaveProperty(
      'AppStatusResponseDto',
    );
    expect(response.body.components.schemas).toHaveProperty('ProblemDetails');
    expect(response.body.components.schemas).toHaveProperty(
      'ProblemDirectoryResponseDto',
    );
    expect(response.body.components.schemas).toHaveProperty('ProblemDocDto');
    expect(response.body.components.schemas).toHaveProperty(
      'ValidationFieldError',
    );
    expect(response.body.components.schemas).toHaveProperty(
      'LivenessResponseDto',
    );
    expect(response.body.components.schemas).toHaveProperty(
      'ReadinessResponseDto',
    );
    expect(response.body.components.schemas).not.toHaveProperty('User');
    expect(response.body.components.securitySchemes.cookie).toMatchObject({
      type: 'apiKey',
      in: 'cookie',
    });
  });

  it('serves Better Auth native 3.1.1 OpenAPI document at /docs-auth-json', async () => {
    const response = await request(app.getHttpServer())
      .get('/docs-auth-json')
      .expect(200);

    expect(response.body.openapi).toBe('3.1.1');
    expect(response.body.paths).toHaveProperty('/sign-in/email');
    expect(response.body.paths).toHaveProperty('/sign-up/email');
    expect(response.body.paths).toHaveProperty('/sign-out');

    const original = await app
      .get<AuthService<AppAuth>>(AuthService)
      .api.generateOpenAPISchema();
    expect(response.body).toEqual(JSON.parse(JSON.stringify(original)));
  });

  it('authorizes Scalar scripts with a fresh CSP nonce per response', async () => {
    const first = await request(app.getHttpServer()).get('/docs').expect(200);
    const second = await request(app.getHttpServer()).get('/docs').expect(200);

    const policy = first.headers['content-security-policy'] as string;
    const nonce = policy.match(/'nonce-([^']+)'/)?.[1];
    expect(nonce).toBeDefined();
    expect(first.text).toContain(`nonce="${nonce}"`);
    expect(policy).not.toBe(second.headers['content-security-policy']);
    expect(policy).toContain("script-src 'self' 'nonce-");
    expect(policy).toContain("connect-src 'self'");
    expect(policy).not.toContain('unsafe-eval');

    const api = await request(app.getHttpServer())
      .get('/api/health/live')
      .expect(200);
    expect(api.headers['content-security-policy']).toContain(
      "script-src 'self';",
    );
    expect(api.headers['content-security-policy']).not.toContain('nonce-');
  });

  it('disables /docs and OpenAPI endpoints when DOCS_ENABLED=false', async () => {
    const previous = process.env.DOCS_ENABLED;
    process.env.DOCS_ENABLED = 'false';

    const restricted = await createTestApp({
      options: { disableLogger: true },
    });

    try {
      await request(restricted.app.getHttpServer()).get('/docs').expect(404);
      await request(restricted.app.getHttpServer())
        .get('/docs-json')
        .expect(404);
      await request(restricted.app.getHttpServer())
        .get('/docs-auth-json')
        .expect(404);
    } finally {
      if (previous === undefined) {
        delete process.env.DOCS_ENABLED;
      } else {
        process.env.DOCS_ENABLED = previous;
      }
      await restricted.close();
    }
  });
});
