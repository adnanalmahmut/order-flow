import type { Server } from 'node:http';
import type { ConfigType } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Logger } from 'nestjs-pino';
import { AppModule } from './app.module.js';
import { configureApp } from './app.setup.js';
import { ApiExpressAdapter } from './common/http/api-express.adapter.js';
import { configs } from './config/index.js';
import { HealthService } from './infrastructure/health/health.service.js';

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
    const drainMs = appConf.shutdownDrainMs;
    logger.log({ event: 'api_signal_received', signal, drainMs });
    const timeoutMs = drainMs + API_SHUTDOWN_TIMEOUT_MS;
    const forceTimer = setTimeout(() => {
      logger.error(
        { event: 'api_shutdown_timeout', timeoutMs },
        'API shutdown timed out; forcing exit',
      );
      process.exit(1);
    }, timeoutMs);
    forceTimer.unref?.();

    // Fail readiness but keep serving until the proxy stops routing here;
    // closing immediately would surface in-flight 503s and refused dials.
    app.get(HealthService).beginDrain();
    void new Promise((resolve) => setTimeout(resolve, drainMs))
      .then(() => app.close())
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
