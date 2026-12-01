import { Inject, Injectable, type OnApplicationShutdown } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { type Job, type JobsOptions, Queue } from 'bullmq';
import type { Redis } from 'ioredis';
import { PinoLogger } from 'nestjs-pino';
import { queueConfig } from '../../config/index.js';
import {
  assertRedisQueuePolicy,
  createProducerRedisClient,
} from './queue-connection.factory.js';
import { Metrics } from '../observability/telemetry.metrics.js';
import { addActiveSpanEvent } from '../observability/telemetry.tracing.js';
import { createQueueTelemetry } from './queue-telemetry.js';
import { ALL_QUEUE_NAMES, type QueueName } from './queue.constants.js';
import {
  QUEUE_PAYLOAD_SCHEMAS,
  type QueueJobPayloadMap,
} from './queue.contracts.js';

export interface EnqueueOptions {
  jobId?: string;
  delayMs?: number;
  attempts?: number;
  backoff?: JobsOptions['backoff'];
}

@Injectable()
export class QueueProducerService implements OnApplicationShutdown {
  private readonly queues = new Map<QueueName, Queue>();
  private client: Redis | null = null;
  private policyChecked = false;
  private closed = false;

  constructor(
    @Inject(queueConfig.KEY)
    private readonly config: ConfigType<typeof queueConfig>,
    private readonly logger: PinoLogger,
  ) {
    this.logger.setContext(QueueProducerService.name);
  }

  private getOrCreateClient(): Redis {
    if (!this.client) {
      this.client = createProducerRedisClient(
        this.config.redisUrl,
        this.config.connectTimeoutMs,
        this.logger,
        'queue-producer',
      );
    }
    return this.client;
  }

  private getOrCreateQueue(name: QueueName): Queue {
    if (this.closed) {
      throw new Error('QueueProducerService is closed');
    }
    let queue = this.queues.get(name);
    if (!queue) {
      const client = this.getOrCreateClient();
      const telemetry = createQueueTelemetry();
      queue = new Queue(name, {
        connection: client,
        prefix: this.config.prefix,
        ...(telemetry ? { telemetry } : {}),
        defaultJobOptions: {
          attempts: this.config.attempts,
          backoff: {
            type: 'exponential',
            delay: this.config.backoffDelayMs,
            jitter: this.config.backoffJitter,
          },
          removeOnComplete: this.config.removeOnComplete,
          removeOnFail: this.config.removeOnFail,
        },
      });
      queue.on('error', (error: Error) => {
        this.logger.warn(
          { event: 'queue_error', queue: name, reason: error.message },
          'BullMQ queue error',
        );
      });
      this.queues.set(name, queue);
    }
    return queue;
  }

  async ensureConnectedAndVerified(): Promise<void> {
    const client = this.getOrCreateClient();
    if (client.status === 'wait') {
      await client.connect();
    }
    await client.ping();
    if (!this.policyChecked) {
      this.policyChecked = true;
      await assertRedisQueuePolicy(client, this.logger);
    }
  }

  async enqueue<Q extends QueueName>(
    queueName: Q,
    jobName: string,
    payload: QueueJobPayloadMap[Q],
    options: EnqueueOptions = {},
  ): Promise<Job<QueueJobPayloadMap[Q]>> {
    const validated = QUEUE_PAYLOAD_SCHEMAS[queueName].parse(payload);
    const client = this.getOrCreateClient();
    if (client.status === 'wait') {
      await client.connect();
    }
    if (!this.policyChecked) {
      this.policyChecked = true;
      await assertRedisQueuePolicy(client, this.logger);
    }

    const queue = this.getOrCreateQueue(queueName);
    const jobOptions: JobsOptions = {
      ...(options.jobId !== undefined ? { jobId: options.jobId } : {}),
      ...(options.delayMs !== undefined && options.delayMs > 0
        ? { delay: options.delayMs }
        : {}),
      ...(options.attempts !== undefined ? { attempts: options.attempts } : {}),
      ...(options.backoff !== undefined ? { backoff: options.backoff } : {}),
    };

    return (await this.timedAdd(
      queueName,
      queue,
      jobName,
      validated,
      jobOptions,
    )) as Job<QueueJobPayloadMap[Q]>;
  }

  private async timedAdd(
    queueName: QueueName,
    queue: Queue,
    jobName: string,
    payload: unknown,
    jobOptions: JobsOptions,
  ): Promise<Job> {
    const started = performance.now();
    try {
      const job = await queue.add(jobName, payload, jobOptions);
      Metrics.queueEnqueued(queueName, performance.now() - started, false);
      return job;
    } catch (error) {
      Metrics.queueEnqueued(queueName, performance.now() - started, true);
      throw error;
    }
  }

  /**
   * Enqueues a job only if no active/waiting/delayed job with the same deterministic
   * jobId already exists. Retained terminal jobs (completed/failed) are removed
   * before re-enqueuing so PostgreSQL remains the source of truth for due work.
   */
  async enqueueCoalesced<Q extends QueueName>(
    queueName: Q,
    jobName: string,
    payload: QueueJobPayloadMap[Q],
    options: EnqueueOptions & { jobId: string },
  ): Promise<{ enqueued: boolean; job?: Job<QueueJobPayloadMap[Q]> }> {
    const validated = QUEUE_PAYLOAD_SCHEMAS[queueName].parse(payload);
    const client = this.getOrCreateClient();
    if (client.status === 'wait') {
      await client.connect();
    }
    if (!this.policyChecked) {
      this.policyChecked = true;
      await assertRedisQueuePolicy(client, this.logger);
    }

    const queue = this.getOrCreateQueue(queueName);
    const existing = await queue.getJob(options.jobId);
    if (existing) {
      const state = await existing.getState();
      if (
        state === 'waiting' ||
        state === 'active' ||
        state === 'delayed' ||
        state === 'waiting-children' ||
        state === 'prioritized'
      ) {
        addActiveSpanEvent('queue.job.coalesced', {
          'messaging.destination.name': queueName,
          'orderflow.queue.existing_state': state,
        });
        return { enqueued: false };
      }
      if (state === 'completed' || state === 'failed' || state === 'unknown') {
        try {
          await existing.remove();
        } catch {
          // Another scheduler or worker may have already removed or replaced it.
        }
      }
    }

    const jobOptions: JobsOptions = {
      jobId: options.jobId,
      ...(options.delayMs !== undefined && options.delayMs > 0
        ? { delay: options.delayMs }
        : {}),
      ...(options.attempts !== undefined ? { attempts: options.attempts } : {}),
      ...(options.backoff !== undefined ? { backoff: options.backoff } : {}),
    };

    const job = (await this.timedAdd(
      queueName,
      queue,
      jobName,
      validated,
      jobOptions,
    )) as Job<QueueJobPayloadMap[Q]>;
    return { enqueued: true, job };
  }

  /**
   * Exposed for diagnostics and tests that inspect BullMQ queue counts.
   */
  getQueue(queueName: QueueName): Queue {
    return this.getOrCreateQueue(queueName);
  }

  async getDiagnosticsSummary(): Promise<
    Record<
      QueueName,
      { waiting: number; active: number; delayed: number; failed: number }
    >
  > {
    await this.ensureConnectedAndVerified();
    const entries = await Promise.all(
      ALL_QUEUE_NAMES.map(async (name) => {
        const counts = await this.getOrCreateQueue(name).getJobCounts(
          'waiting',
          'active',
          'delayed',
          'failed',
        );
        return [
          name,
          {
            waiting: counts.waiting ?? 0,
            active: counts.active ?? 0,
            delayed: counts.delayed ?? 0,
            failed: counts.failed ?? 0,
          },
        ] as const;
      }),
    );
    return Object.fromEntries(entries) as Record<
      QueueName,
      { waiting: number; active: number; delayed: number; failed: number }
    >;
  }

  async onApplicationShutdown(): Promise<void> {
    await this.close();
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;

    for (const queue of this.queues.values()) {
      await queue.close().catch(() => undefined);
    }
    this.queues.clear();

    if (this.client) {
      const client = this.client;
      this.client = null;
      if (client.status !== 'end' && client.status !== 'wait') {
        await client.quit().catch(() => client.disconnect());
      } else {
        client.disconnect();
      }
    }
  }
}
