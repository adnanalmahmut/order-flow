import {
  RequestMethod,
  StandardSchemaSerializerInterceptor,
  VERSION_NEUTRAL,
  VersioningType,
} from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { NextFunction, Request, Response } from 'express';
import helmet from 'helmet';
import { Logger } from 'nestjs-pino';

import { resolveRequestId } from './common/http/request-id.js';
import { createValidationPipe } from './common/validation/validation.pipe.js';
import { configs } from './config/index.js';

const { httpConfig, securityConfig } = configs;

export interface ConfigureAppOptions {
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
    next();
  });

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

  // Better Auth owns CSRF on its version-neutral namespace and receives the raw body.
  app.enableCsrfProtection({
    trustedOrigins: security.trustedOrigins,
    exclude: [
      { path: 'auth', method: RequestMethod.ALL, version: VERSION_NEUTRAL },
      {
        path: 'auth/{*path}',
        method: RequestMethod.ALL,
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

  return app;
}
