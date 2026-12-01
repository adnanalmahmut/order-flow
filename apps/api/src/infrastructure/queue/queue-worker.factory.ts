import { Inject, Injectable, type OnApplicationShutdown } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { type Job, UnrecoverableError, Worker } from 'bullmq';
import type { Redis } from 'ioredis';
import { PinoLogger } from 'nestjs-pino';
import { queueConfig } from '../../config/index.js';
import { SpanKind } from '@opentelemetry/api';
import { Metrics } from '../observability/telemetry.metrics.js';
import { getTracer, SPAN } from '../observability/telemetry.tracing.js';
import { createWorkerRedisClient } from './queue-connection.factory.js';
import { createQueueTelemetry } from './queue-telemetry.js';
import type { QueueName } from './queue.constants.js';
import {
  QUEUE_PAYLOAD_SCHEMAS,
  type QueueJobPayloadMap,
} from './queue.contracts.js';

export interface CreateWorkerOptions {
  concurrency?: number;
  lockDurationMs?: number;
  stalledIntervalMs?: number;
  maxStalledCount?: number;
  skipStalledCheck?: boolean;
  skipLockRenewal?: boolean;
  autorun?: boolean;
}

export interface ManagedWorkerHandle<Q extends QueueName = QueueName> {
  readonly queueName: Q;
  readonly worker: Worker<QueueJobPayloadMap[Q]>;
  waitUntilReady(): Promise<void>;
  close(): Promise<void>;
}

@Injectable()
export class QueueWorkerFactory implements OnApplicationShutdown {
  private readonly activeHandles = new Set<{ close(): Promise<void> }>();

  constructor(
    @Inject(queueConfig.KEY)
    private readonly config: ConfigType<typeof queueConfig>,
    private readonly logger: PinoLogger,
  ) {
    this.logger.setContext(QueueWorkerFactory.name);
  }

  createWorker<Q extends QueueName>(
    queueName: Q,
    handler: (
      payload: QueueJobPayloadMap[NoInfer<Q>],
      job: Job<QueueJobPayloadMap[NoInfer<Q>]>,
    ) => Promise<void>,
    options: CreateWorkerOptions = {},
  ): ManagedWorkerHandle<Q> {
    // Each worker gets its own dedicated blocking ioredis connection.
    const connection: Redis = createWorkerRedisClient(
      this.config.redisUrl,
      this.config.connectTimeoutMs,
      this.logger,
      `worker:${queueName}`,
    );

    const schema = QUEUE_PAYLOAD_SCHEMAS[queueName];
    const telemetry = createQueueTelemetry();
    const worker = new Worker<QueueJobPayloadMap[Q]>(
      queueName,
      async (job) => {
        const parsed = schema.safeParse(job.data);
        if (!parsed.success) {
          this.logger.warn(
            {
              event: 'queue_job_invalid_payload',
              queue: queueName,
              jobId: job.id,
              jobName: job.name,
            },
            'Rejected invalid queue job payload as unrecoverable',
          );
          throw new UnrecoverableError('INVALID_QUEUE_JOB_PAYLOAD');
        }
        const finished = Metrics.queueJobStarted(queueName);
        const started = performance.now();
        try {
          await handler(parsed.data, job);
          Metrics.queueJobFinished(
            queueName,
            'completed',
            performance.now() - started,
          );
        } catch (error) {
          // attemptsMade counts prior attempts; this one is the (n+1)th.
          const willRetry =
            !(error instanceof UnrecoverableError) &&
            job.attemptsMade + 1 < (job.opts.attempts ?? 1);
          Metrics.queueJobFinished(
            queueName,
            willRetry ? 'retried' : 'failed',
            performance.now() - started,
          );
          throw error;
        } finally {
          finished();
        }
      },
      {
        connection,
        prefix: this.config.prefix,
        concurrency: options.concurrency ?? this.config.concurrency,
        lockDuration: options.lockDurationMs ?? this.config.lockDurationMs,
        stalledInterval:
          options.stalledIntervalMs ?? this.config.stalledIntervalMs,
        maxStalledCount: options.maxStalledCount ?? this.config.maxStalledCount,
        skipStalledCheck: options.skipStalledCheck ?? false,
        skipLockRenewal: options.skipLockRenewal ?? false,
        autorun: options.autorun ?? true,
        ...(telemetry ? { telemetry } : {}),
      },
    );

    worker.on('error', (error: Error) => {
      this.logger.warn(
        {
          event: 'queue_worker_error',
          queue: queueName,
          reason: error.message,
        },
        'BullMQ worker error',
      );
    });

    worker.on('failed', (job, error) => {
      this.logger.warn(
        {
          event: 'queue_job_failed',
          queue: queueName,
          jobId: job?.id,
          jobName: job?.name,
          attemptsMade: job?.attemptsMade,
          reason: error.message,
        },
        'BullMQ job failed',
      );
    });

    worker.on('stalled', (jobId) => {
      Metrics.queueJobStalled(queueName);
      // Stalls are detected by a background scan with no request context, so
      // they get their own short span rather than reviving the job's trace.
      getTracer()
        .startSpan(SPAN.queueJobStalled, {
          kind: SpanKind.INTERNAL,
          attributes: {
            'messaging.system': 'bullmq',
            'messaging.destination.name': queueName,
            'messaging.message.id': String(jobId),
          },
        })
        .end();
      this.logger.warn(
        {
          event: 'queue_job_stalled',
          queue: queueName,
          jobId,
        },
        'BullMQ job stalled and returned for recovery',
      );
    });

    let closed = false;
    const handle: ManagedWorkerHandle<Q> = {
      queueName,
      worker,
      async waitUntilReady(): Promise<void> {
        await worker.waitUntilReady();
      },
      close: async (): Promise<void> => {
        if (closed) return;
        closed = true;
        this.activeHandles.delete(handle);

        let timer: NodeJS.Timeout | undefined;
        try {
          await Promise.race([
            worker.close(),
            new Promise<void>((resolve) => {
              timer = setTimeout(() => {
                this.logger.warn(
                  { event: 'queue_worker_shutdown_timeout', queue: queueName },
                  'Timed out waiting for BullMQ worker to finish active jobs; forcing close',
                );
                void worker.close(true).finally(resolve);
              }, this.config.workerShutdownTimeoutMs);
              timer.unref?.();
            }),
          ]);
        } finally {
          if (timer) clearTimeout(timer);
          if (connection.status !== 'end' && connection.status !== 'wait') {
            await connection.quit().catch(() => connection.disconnect());
          } else {
            connection.disconnect();
          }
        }
      },
    };

    this.activeHandles.add(handle);
    return handle;
  }

  async onApplicationShutdown(): Promise<void> {
    await Promise.all([...this.activeHandles].map((handle) => handle.close()));
  }
}
