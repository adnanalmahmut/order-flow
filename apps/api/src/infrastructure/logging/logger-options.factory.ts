import type { ConfigType } from '@nestjs/config';
import type { Params } from 'nestjs-pino';

import { resolveRequestId } from '../../common/http/request-id.js';
import type { appConfig, loggingConfig } from '../../config/index.js';

export function createLoggerOptions(
  app: ConfigType<typeof appConfig>,
  logging: ConfigType<typeof loggingConfig>,
): Params {
  return {
    pinoHttp: {
      level: logging.level,

      genReqId: resolveRequestId,

      base: {
        service: app.name,
        environment: app.env,
      },

      customAttributeKeys: {
        reqId: 'requestId',
      },

      quietReqLogger: true,

      transport: logging.pretty
        ? {
            target: 'pino-pretty',
            options: {
              colorize: true,
              singleLine: true,
              translateTime: 'SYS:standard',
              ignore: 'pid,hostname',
            },
          }
        : undefined,

      serializers: {
        req: (request: { url?: string; [key: string]: unknown }) => {
          const path = request.url?.split('?')[0];
          return {
            ...request,
            // Authentication callbacks can carry credentials in path segments too.
            url:
              path === '/api/auth' || path?.startsWith('/api/auth/')
                ? '/api/auth'
                : path,
          };
        },
      },

      redact: {
        paths: [
          'req.headers.authorization',
          'req.headers.cookie',
          'req.headers.referer',
          'req.headers["x-api-key"]',
          'token',
          'accessToken',
          'refreshToken',
          'password',
          'secret',
          'connectionString',
          'databaseUrl',
          'redisUrl',
          'sessionId',
          '*.sessionId',
          'req.body',
          'req.rawBody',
          'req.query',
          'req.params',
          'res.body',
          'session',
          '*.session',
          '*.token',
          '*.accessToken',
          '*.refreshToken',
          '*.password',
          '*.secret',
          '*.connectionString',
          '*.databaseUrl',
          '*.redisUrl',
          'res.headers["set-cookie"]',

          'variables',
          'actionUrl',
          '*.variables',
          '*.actionUrl',
          'clientSecret',
          '*.clientSecret',
          'idempotencyKey',
          '*.idempotencyKey',
          'webhookSecret',
          '*.webhookSecret',
          'req.headers["stripe-signature"]',
          'req.headers["idempotency-key"]',
          'cardNumber',
          '*.cardNumber',
          'cvc',
          '*.cvc',
        ],

        remove: true,
      },

      autoLogging: {
        ignore: (req) =>
          req.url === '/api/health/live' || req.url === '/api/health/ready',
      },
    },
  };
}
