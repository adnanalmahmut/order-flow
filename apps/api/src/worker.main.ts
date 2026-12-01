import { NestFactory } from '@nestjs/core';
import { Logger } from 'nestjs-pino';
import { WorkerModule } from './worker.module.js';

async function bootstrapWorker(): Promise<void> {
  const app = await NestFactory.createApplicationContext(WorkerModule, {
    bufferLogs: true,
  });

  const logger = app.get(Logger);
  app.useLogger(logger);
  app.enableShutdownHooks();

  await app.init();

  await new Promise<void>((resolve) => {
    let shuttingDown = false;
    const keepalive = setInterval(() => undefined, 60_000);

    const handleSignal = (signal: NodeJS.Signals) => {
      if (shuttingDown) return;
      shuttingDown = true;
      clearInterval(keepalive);
      logger.log({ event: 'worker_signal_received', signal });
      void app
        .close()
        .catch((error: unknown) => {
          logger.error(
            {
              event: 'worker_shutdown_error',
              reason: error instanceof Error ? error.message : 'unknown_error',
            },
            'Failed during worker shutdown',
          );
          process.exitCode = 1;
        })
        .finally(resolve);
    };

    process.once('SIGINT', () => handleSignal('SIGINT'));
    process.once('SIGTERM', () => handleSignal('SIGTERM'));
  });
}

await bootstrapWorker();
