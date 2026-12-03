import { RedisToken } from '@nestjs-redis/client';
import { Global, Module } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { getDrizzleToken } from '@nestjs/drizzle';
import { AuthModule } from '@thallesp/nestjs-better-auth';
import type { Request, Response } from 'express';
import { PinoLogger } from 'nestjs-pino';
import type { RedisClientType } from 'redis';

import { authConfig, httpConfig, securityConfig } from '../../config/index.js';
import type { Database } from '../database/database.types.js';
import { AuthMailService } from '../mail/auth-mail.service.js';
import { MailInfrastructureModule } from '../mail/mail.module.js';
import { RedisInfrastructureModule } from '../redis/redis.module.js';
import { AUTH_CLIENT_IP_HEADER, createAuth } from './auth.factory.js';

@Global()
@Module({
  imports: [
    AuthModule.forRootAsync({
      imports: [RedisInfrastructureModule, MailInfrastructureModule],
      inject: [
        authConfig.KEY,
        securityConfig.KEY,
        getDrizzleToken(),
        RedisToken(),
        httpConfig.KEY,
        PinoLogger,
        AuthMailService,
      ],
      useFactory: (
        config: ConfigType<typeof authConfig>,
        security: ConfigType<typeof securityConfig>,
        db: Database,
        redis: RedisClientType,
        http: ConfigType<typeof httpConfig>,
        logger: PinoLogger,
        mail: AuthMailService,
      ) => ({
        auth: createAuth(
          { ...config, trustedOrigins: security.trustedOrigins },
          db,
          redis,
          logger,
          mail,
        ),
        disableTrustedOriginsCors: true,
        middleware: (request: Request, _response: Response, next) => {
          // The Node adapter reads headers directly when constructing its Request.
          // Resolve them through Express so both limiters share the same trust boundary.
          if (request.ip) {
            request.headers[AUTH_CLIENT_IP_HEADER] = request.ip;
          } else {
            delete request.headers[AUTH_CLIENT_IP_HEADER];
          }
          request.headers['x-forwarded-proto'] = request.protocol;
          return next();
        },
        // These parsers skip /api/auth so Better Auth receives the raw stream, while preserving rawBody for webhook HMAC verification.
        bodyParser: {
          rawBody: true,
          json: { limit: http.body.jsonLimit },
          urlencoded: { limit: http.body.urlencodedLimit, extended: true },
        },
      }),
    }),
  ],
  exports: [AuthModule],
})
export class AuthenticationInfrastructureModule {}
