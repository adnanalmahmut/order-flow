import type { ConfigType } from '@nestjs/config';
import type { Params } from 'nestjs-pino';

import { resolveRequestId } from '../../common/http/request-id.js';
import type { appConfig, loggingConfig } from '../../config/index.js';
import { getTelemetryRuntime } from '../observability/telemetry.bootstrap.js';
import { getActiveTraceFields } from '../observability/telemetry.context.js';

export function createLoggerOptions(
  app: ConfigType<typeof appConfig>,
  logging: ConfigType<typeof loggingConfig>,
): Params {
  const telemetry = getTelemetryRuntime();
  const logSink = telemetry.logSink;

  return {
    pinoHttp: {
      level: logging.level,

      // Resolved per log call from the active async context, never cached.
      mixin: getActiveTraceFields,

      // Exactly one export path besides stdout: the already-serialized and
      // already-redacted line is mirrored to OTLP when log export is enabled.
      ...(logSink
        ? {
            hooks: {
              streamWrite: (line: string) => {
                logSink(line);
                return line;
              },
            },
          }
        : {}),

      genReqId: resolveRequestId,

      base: {
        service: telemetry.enabled ? telemetry.serviceName : app.name,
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
