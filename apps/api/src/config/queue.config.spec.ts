import { afterEach, describe, expect, it, vi } from 'vitest';
import queueConfig from './queue.config.js';

describe('queueConfig', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('defaults QUEUE_REDIS_URL to REDIS_URL with bounded queue settings', () => {
    vi.stubEnv('REDIS_URL', 'redis://localhost:6379');
    expect(queueConfig()).toEqual({
      redisUrl: 'redis://localhost:6379',
      prefix: 'orderflow-q',
      concurrency: 5,
      attempts: 5,
      backoffDelayMs: 1_000,
      backoffJitter: 0.5,
      lockDurationMs: 30_000,
      stalledIntervalMs: 30_000,
      maxStalledCount: 2,
      removeOnComplete: { count: 500, age: 86_400 },
      removeOnFail: { count: 1_000, age: 604_800 },
      connectTimeoutMs: 5_000,
      workerShutdownTimeoutMs: 15_000,
      consumersEnabled: false,
      outbox: {
        relayIntervalMs: 1_000,
        relayBatchSize: 50,
        leaseMs: 30_000,
        dispatchedTimeoutMs: 60_000,
        repairIntervalMs: 15_000,
        maxProcessAttempts: 5,
        maxDispatchAttempts: 20,
      },
    });
  });

  it('uses dedicated QUEUE_REDIS_URL and overrides when specified', () => {
    vi.stubEnv('REDIS_URL', 'redis://localhost:6379');
    vi.stubEnv('QUEUE_REDIS_URL', 'rediss://queue-host:6380/2');
    vi.stubEnv('QUEUE_PREFIX', 'orderflow_prod');
    vi.stubEnv('QUEUE_CONCURRENCY', '12');
    vi.stubEnv('WORKER_CONSUMERS_ENABLED', 'true');

    const cfg = queueConfig();
    expect(cfg.redisUrl).toBe('rediss://queue-host:6380/2');
    expect(cfg.prefix).toBe('orderflow_prod');
    expect(cfg.concurrency).toBe(12);
    expect(cfg.consumersEnabled).toBe(true);
  });

  it('enables worker consumers outside test when WORKER_CONSUMERS_ENABLED is unset', () => {
    vi.stubEnv('NODE_ENV', 'development');
    vi.stubEnv('REDIS_URL', 'redis://localhost:6379');
    expect(queueConfig().consumersEnabled).toBe(true);
  });

  it('rejects QUEUE_PREFIX containing colons or spaces', () => {
    vi.stubEnv('REDIS_URL', 'redis://localhost:6379');
    vi.stubEnv('QUEUE_PREFIX', 'orderflow:bad');
    expect(() => queueConfig()).toThrow();
  });

  it('rejects invalid QUEUE_REDIS_URL scheme', () => {
    vi.stubEnv('REDIS_URL', 'redis://localhost:6379');
    vi.stubEnv('QUEUE_REDIS_URL', 'http://localhost:6379');
    expect(() => queueConfig()).toThrow();
  });
});
