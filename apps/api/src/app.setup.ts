import {
  StandardSchemaSerializerInterceptor,
  VersioningType,
} from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import helmet from 'helmet';

import { createValidationPipe } from './common/validation/validation.pipe.js';
import { configs } from './config/index.js';

const { httpConfig, securityConfig } = configs;

/**
 * Applies global HTTP settings (Security, Body limits, Proxy, CORS, CSRF,
 * Validation, Serialization, Prefix, Versioning).
 */
export async function configureApp(
  app: NestExpressApplication,
): Promise<NestExpressApplication> {
  const httpConf = app.get<ConfigType<typeof httpConfig>>(httpConfig.KEY);
  const security = app.get<ConfigType<typeof securityConfig>>(
    securityConfig.KEY,
  );

  app.use(helmet());

  app.useBodyParser('json', { limit: httpConf.body.jsonLimit });
  app.useBodyParser('urlencoded', {
    limit: httpConf.body.urlencodedLimit,
    extended: true,
  });

  if (httpConf.trustProxy) {
    app.set('trust proxy', httpConf.trustProxy);
  }

  app.enableCors({
    origin: security.trustedOrigins,
    credentials: true,
  });

  app.enableCsrfProtection({
    trustedOrigins: security.trustedOrigins,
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
