import { writeFile } from 'node:fs/promises';
import type { ConfigType } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { Logger } from 'nestjs-pino';
import { queueConfig } from './config/index.js';
import { WorkerModule } from './worker.module.js';

export async function bootstrapWorker(): Promise<void> {
  const app = await NestFactory.createApplicationContext(WorkerModule, {
    bufferLogs: true,
  });

  const logger = app.get(Logger);
  app.useLogger(logger);

  await app.init();

  const queueCfg = app.get<ConfigType<typeof queueConfig>>(queueConfig.KEY);
  const heartbeatFile = process.env.ORDERFLOW_WORKER_HEARTBEAT_FILE;
  if (heartbeatFile) {
    await writeFile(heartbeatFile, '', { mode: 0o600 });
  }

  await new Promise<void>((resolve) => {
    let shuttingDown = false;
    const keepalive = setInterval(
      () => {
        if (heartbeatFile) {
          void writeFile(heartbeatFile, '', { mode: 0o600 }).catch(() => {
            logger.warn({ event: 'worker_heartbeat_write_failed' });
          });
        }
      },
      heartbeatFile ? 5_000 : 60_000,
    );

    const handleSignal = (signal: NodeJS.Signals) => {
      if (shuttingDown) return;
      shuttingDown = true;
      clearInterval(keepalive);
      logger.log({ event: 'worker_signal_received', signal });
      const forceTimer = setTimeout(() => {
        logger.error(
          {
            event: 'worker_shutdown_timeout',
            timeoutMs: queueCfg.workerShutdownTimeoutMs,
          },
          'Worker shutdown timed out; forcing exit',
        );
        process.exit(1);
      }, queueCfg.workerShutdownTimeoutMs);
      forceTimer.unref?.();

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
        .finally(() => {
          clearTimeout(forceTimer);
          resolve();
        });
    };

    process.once('SIGINT', () => handleSignal('SIGINT'));
    process.once('SIGTERM', () => handleSignal('SIGTERM'));
  });
}
