import {
  RequestMethod,
  StandardSchemaSerializerInterceptor,
  VERSION_NEUTRAL,
  VersioningType,
} from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { type AbstractHttpAdapter, Reflector } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { SwaggerModule } from '@nestjs/swagger';
import { apiReference } from '@scalar/nestjs-api-reference';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import helmet from 'helmet';
import { Logger } from 'nestjs-pino';
import { randomBytes } from 'node:crypto';

import { resolveRequestId } from './common/http/request-id.js';
import { createValidationPipe } from './common/validation/validation.pipe.js';
import { configs } from './config/index.js';
import { Metrics } from './infrastructure/observability/telemetry.metrics.js';
import {
  markRequestUnrouted,
  recordMatchedRoute,
} from './infrastructure/observability/telemetry.tracing.js';
import {
  createBetterAuthOpenApiDocument,
  createOpenApiDocument,
} from './openapi/openapi.document.js';

const { appConfig, httpConfig, securityConfig } = configs;

export interface ConfigureAppOptions {
  /** Disable Swagger/OpenAPI documentation */
  disableSwagger?: boolean;
  /** Disable OpenAPI and Scalar documentation endpoints */
  disableDocs?: boolean;
  /** Disable logger during tests */
  disableLogger?: boolean;
}

/**
 * Applies global HTTP settings (Logging, Request ID, Security, Proxy,
 * CORS, CSRF, Validation, Serialization, Prefix, Versioning).
 */
export async function configureApp(
  app: NestExpressApplication,
  options: ConfigureAppOptions = {},
): Promise<NestExpressApplication> {
  if (!options.disableLogger) {
    app.useLogger(app.get(Logger));
  }

  app.use((request: Request, response: Response, next: NextFunction) => {
    resolveRequestId(request, response);
    markRequestUnrouted();
    const finished = Metrics.httpRequestStarted(request.method);
    response.once('close', finished);
    next();
  });

  // Gives HTTP spans and metrics the matched route template (never the raw
  // path). Must be registered before routes are mapped during init.
  (app.getHttpAdapter() as unknown as AbstractHttpAdapter).setOnRouteTriggered(
    recordMatchedRoute,
  );

  const appConf = app.get<ConfigType<typeof appConfig>>(appConfig.KEY);
  const httpConf = app.get<ConfigType<typeof httpConfig>>(httpConfig.KEY);
  const security = app.get<ConfigType<typeof securityConfig>>(
    securityConfig.KEY,
  );

  app.use(helmet());

  if (httpConf.trustProxy) {
    app.set('trust proxy', httpConf.trustProxy);
  }

  app.enableCors({
    origin: security.trustedOrigins,
    credentials: true,
  });

  // Better Auth owns CSRF on its version-neutral namespace; Stripe webhooks authenticate via HMAC signatures.
  app.enableCsrfProtection({
    trustedOrigins: security.trustedOrigins,
    exclude: [
      { path: 'auth', method: RequestMethod.ALL, version: VERSION_NEUTRAL },
      {
        path: 'auth/{*path}',
        method: RequestMethod.ALL,
        version: VERSION_NEUTRAL,
      },
      {
        path: 'webhooks/stripe',
        method: RequestMethod.POST,
        version: VERSION_NEUTRAL,
      },
    ],
  });

  app.useGlobalPipes(createValidationPipe());

  app.useGlobalInterceptors(
    new StandardSchemaSerializerInterceptor(app.get(Reflector)),
  );

  app.setGlobalPrefix('api');

  app.enableVersioning({
    type: VersioningType.URI,
    defaultVersion: '1',
  });

  const docsDisabled =
    options.disableDocs ?? options.disableSwagger ?? !appConf.docsEnabled;
  if (!docsDisabled) {
    const openApiDocument = await createOpenApiDocument(app);
    const authDocument = await createBetterAuthOpenApiDocument(app);

    SwaggerModule.setup('docs', app, openApiDocument, {
      ui: false,
    });

    const serveScalar = (
      request: Request,
      response: Response,
      next: NextFunction,
    ) => {
      const nonce = randomBytes(16).toString('base64');
      const reference = apiReference({
        sources: [
          { title: 'Business API', slug: 'business', url: '/docs-json' },
          { title: 'Better Auth', slug: 'auth', url: '/docs-auth-json' },
        ],
        pageTitle: 'OrderFlow API Reference',
        withDefaultFonts: false,
        nonce,
      }) as RequestHandler;

      // Authorize Scalar inline bootstrap per response while keeping strict CSP everywhere else.
      helmet.contentSecurityPolicy({
        directives: {
          scriptSrc: ["'self'", `'nonce-${nonce}'`],
          connectSrc: ["'self'"],
        },
      })(request, response, () => reference(request, response, next));
    };

    const router = app.getHttpAdapter().getInstance();
    router.get('/docs-auth-json', (_request: Request, response: Response) => {
      response.json(authDocument);
    });
    router.get('/docs', serveScalar);
    router.get('/docs/', serveScalar);
  }

  return app;
}
