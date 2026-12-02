import type { Server } from 'node:http';
import type { ConfigType } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Logger } from 'nestjs-pino';
import { AppModule } from './app.module.js';
import { configureApp } from './app.setup.js';
import { ApiExpressAdapter } from './common/http/api-express.adapter.js';
import { configs } from './config/index.js';

const { appConfig } = configs;
const API_SHUTDOWN_TIMEOUT_MS = 15_000;

export async function bootstrapApi(): Promise<void> {
  const app = await NestFactory.create<NestExpressApplication>(
    AppModule,
    new ApiExpressAdapter(),
    {
      bufferLogs: true,
      bodyParser: false,
    },
  );

  await configureApp(app);

  const logger = app.get(Logger);
  const appConf = app.get<ConfigType<typeof appConfig>>(appConfig.KEY);
  const server = (await app.listen(appConf.port)) as Server;
  // Exceed Nginx upstream keepalive (60s) and bound hung client/upstream requests.
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;
  server.requestTimeout = 30_000;

  let shuttingDown = false;
  const handleSignal = (signal: NodeJS.Signals) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.log({ event: 'api_signal_received', signal });
    const forceTimer = setTimeout(() => {
      logger.error(
        {
          event: 'api_shutdown_timeout',
          timeoutMs: API_SHUTDOWN_TIMEOUT_MS,
        },
        'API shutdown timed out; forcing exit',
      );
      process.exit(1);
    }, API_SHUTDOWN_TIMEOUT_MS);
    forceTimer.unref?.();

    void app
      .close()
      .then(() => {
        clearTimeout(forceTimer);
        process.exit(0);
      })
      .catch((error: unknown) => {
        clearTimeout(forceTimer);
        logger.error(
          {
            event: 'api_shutdown_error',
            reason: error instanceof Error ? error.message : 'unknown_error',
          },
          'Failed during API shutdown',
        );
        process.exit(1);
      });
  };

  process.once('SIGINT', () => handleSignal('SIGINT'));
  process.once('SIGTERM', () => handleSignal('SIGTERM'));
}
