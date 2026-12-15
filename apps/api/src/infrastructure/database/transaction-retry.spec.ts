import { ConflictException } from '@nestjs/common';
import { context, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import {
  AlwaysOnSampler,
  type ReadableSpan,
  TracerProvider,
} from '@opentelemetry/sdk-trace';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { SPAN, withSpan } from '../observability/telemetry.tracing.js';
import type { Database } from './database.types.js';
import {
  afterCommit,
  computeTransactionRetryBackoffMs,
  registerTransactionRetryObserver,
  runTransactionWithRetry,
} from './transaction-retry.js';

describe('runTransactionWithRetry', () => {
  const ended: ReadableSpan[] = [];

  beforeAll(() => {
    context.setGlobalContextManager(new AsyncLocalStorageContextManager());
    trace.setGlobalTracerProvider(
      new TracerProvider({
        sampler: new AlwaysOnSampler(),
        spanProcessors: [
          {
            onStart: () => undefined,
            onEnd: (span) => ended.push(span),
            forceFlush: () => Promise.resolve(),
            shutdown: () => Promise.resolve(),
          },
        ],
      }),
    );
  });

  afterAll(() => {
    trace.disable();
    context.disable();
  });

  it('keeps isolation semantics and reports retries to spans and observers', async () => {
    const transaction = vi
      .fn()
      .mockRejectedValueOnce({ code: '40001' })
      .mockRejectedValueOnce({ cause: { code: '40P01' } })
      .mockResolvedValueOnce('ok');
    const db = { transaction } as unknown as Database;
    const retries: string[] = [];
    const unsubscribe = registerTransactionRetryObserver({
      onRetry: (scope, reason) => retries.push(`${scope}:${reason}`),
    });

    await withSpan(SPAN.checkoutCreate, () =>
      runTransactionWithRetry(db, async () => 'ok', {
        scope: 'checkout',
        exhaustedMessage: 'retry',
      }),
    );
    unsubscribe();

    expect(transaction).toHaveBeenCalledTimes(3);
    expect(transaction.mock.calls[0]![1]).toBeUndefined();
    expect(retries).toEqual([
      'checkout:serialization_failure',
      'checkout:deadlock',
    ]);
    const span = ended.find((s) => s.name === 'db.transaction')!;
    expect(span.attributes['orderflow.db.transaction.retries']).toBe(2);
    expect(span.events.map((e) => e.name)).toEqual([
      'db.transaction.retry',
      'db.transaction.retry',
    ]);
  });

  it('throws the configured conflict after exhausting attempts and passes serializable isolation', async () => {
    const transaction = vi.fn().mockRejectedValue({ code: '40001' });
    const db = { transaction } as unknown as Database;
    const exhausted = vi.fn();
    const unsubscribe = registerTransactionRetryObserver({
      onExhausted: exhausted,
    });
    await expect(
      runTransactionWithRetry(db, async () => 'never', {
        scope: 'messaging',
        isolationLevel: 'serializable',
        exhaustedMessage: 'Concurrent payment update; retry request',
      }),
    ).rejects.toThrow(
      new ConflictException('Concurrent payment update; retry request'),
    );
    unsubscribe();
    expect(transaction.mock.calls[0]![1]).toEqual({
      isolationLevel: 'serializable',
    });
    expect(exhausted).toHaveBeenCalledWith(
      'messaging',
      'serialization_failure',
    );
  });

  it('does not create spans outside an existing trace', async () => {
    ended.length = 0;
    const db = {
      transaction: vi.fn().mockResolvedValue('ok'),
    } as unknown as Database;
    await runTransactionWithRetry(db, async () => 'ok', {
      scope: 'messaging',
      exhaustedMessage: 'x',
    });
    expect(ended).toHaveLength(0);
  });

  it('rethrows non-retryable errors immediately without retrying or sleeping', async () => {
    const boom = new Error('constraint violation');
    const sleep = vi.fn().mockResolvedValue(undefined);
    const db = {
      transaction: vi.fn().mockRejectedValue(boom),
    } as unknown as Database;

    await expect(
      runTransactionWithRetry(db, async () => 'never', {
        scope: 'messaging',
        exhaustedMessage: 'retry',
        sleep,
      }),
    ).rejects.toThrow(boom);
    expect(db.transaction).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('computes bounded exponential backoff with full jitter', () => {
    const policy = { initialDelayMs: 15, maxDelayMs: 50 };
    expect(computeTransactionRetryBackoffMs(1, policy, () => 0)).toBe(0);
    expect(computeTransactionRetryBackoffMs(1, policy, () => 1)).toBe(15);
    expect(computeTransactionRetryBackoffMs(2, policy, () => 1)).toBe(30);
    expect(computeTransactionRetryBackoffMs(3, policy, () => 1)).toBe(50);
    expect(computeTransactionRetryBackoffMs(8, policy, () => 0.5)).toBe(25);
    expect(
      computeTransactionRetryBackoffMs(
        1,
        { initialDelayMs: 0, maxDelayMs: 50 },
        () => 1,
      ),
    ).toBe(0);
  });

  it('waits outside failed transactions with bounded jittered backoff and skips sleep on final exhaustion', async () => {
    const events: string[] = [];
    let attempt = 0;
    const db = {
      transaction: vi.fn(async () => {
        attempt += 1;
        events.push(`tx:${attempt}:start`);
        if (attempt < 4) {
          events.push(`tx:${attempt}:reject`);
          throw { code: attempt === 2 ? '40P01' : '40001' };
        }
        events.push(`tx:${attempt}:commit`);
        return 'ok';
      }),
    } as unknown as Database;
    const sleep = vi.fn(async (ms: number) => {
      events.push(`sleep:${ms}`);
    });

    const result = await runTransactionWithRetry(db, async () => 'ok', {
      scope: 'messaging',
      exhaustedMessage: 'retry',
      maxAttempts: 5,
      backoff: { initialDelayMs: 15, maxDelayMs: 40 },
      random: () => 0.5,
      sleep,
    });

    expect(result).toBe('ok');
    expect(events).toEqual([
      'tx:1:start',
      'tx:1:reject',
      'sleep:8',
      'tx:2:start',
      'tx:2:reject',
      'sleep:15',
      'tx:3:start',
      'tx:3:reject',
      'sleep:20',
      'tx:4:start',
      'tx:4:commit',
    ]);

    const exhaustedSleep = vi.fn().mockResolvedValue(undefined);
    const alwaysFailDb = {
      transaction: vi.fn().mockRejectedValue({ code: '40P01' }),
    } as unknown as Database;
    await expect(
      runTransactionWithRetry(alwaysFailDb, async () => 'never', {
        scope: 'messaging',
        exhaustedMessage: 'exhausted',
        maxAttempts: 3,
        backoff: { initialDelayMs: 10, maxDelayMs: 50 },
        random: () => 1,
        sleep: exhaustedSleep,
      }),
    ).rejects.toThrow(new ConflictException('exhausted'));
    expect(exhaustedSleep).toHaveBeenCalledTimes(2);
    expect(exhaustedSleep).toHaveBeenNthCalledWith(1, 10);
    expect(exhaustedSleep).toHaveBeenNthCalledWith(2, 20);
  });

  describe('afterCommit', () => {
    const options = { scope: 'checkout', exhaustedMessage: 'retry' };

    it('runs callbacks only for the attempt that commits', async () => {
      let attempt = 0;
      const db = {
        transaction: vi.fn(async (work: (tx: unknown) => Promise<unknown>) => {
          attempt += 1;
          const result = await work({});
          if (attempt === 1) throw { code: '40001' };
          return result;
        }),
      } as unknown as Database;
      const recorded: number[] = [];
      await runTransactionWithRetry(
        db,
        async () => {
          const current = attempt;
          afterCommit(() => recorded.push(current));
          return 'ok';
        },
        options,
      );
      expect(recorded).toEqual([2]);
    });

    it('drops callbacks when the transaction rolls back', async () => {
      const db = {
        transaction: vi.fn(async (work: (tx: unknown) => Promise<unknown>) =>
          work({}),
        ),
      } as unknown as Database;
      const recorded: string[] = [];
      await expect(
        runTransactionWithRetry(
          db,
          async () => {
            afterCommit(() => recorded.push('committed'));
            throw new Error('business rollback');
          },
          options,
        ),
      ).rejects.toThrow('business rollback');
      expect(recorded).toEqual([]);
    });

    it('defers nested managed transactions to the outermost commit and isolates failing callbacks', async () => {
      const db = {
        transaction: vi.fn(async (work: (tx: unknown) => Promise<unknown>) =>
          work({}),
        ),
      } as unknown as Database;
      const recorded: string[] = [];
      await expect(
        runTransactionWithRetry(
          db,
          async () => {
            await runTransactionWithRetry(
              db,
              async () => {
                afterCommit(() => recorded.push('inner'));
              },
              options,
            );
            expect(recorded).toEqual([]);
            throw new Error('outer rollback');
          },
          options,
        ),
      ).rejects.toThrow('outer rollback');
      expect(recorded).toEqual([]);

      await runTransactionWithRetry(
        db,
        async () => {
          afterCommit(() => {
            throw new Error('telemetry bug');
          });
          afterCommit(() => recorded.push('after'));
        },
        options,
      );
      expect(recorded).toEqual(['after']);
    });

    it('runs immediately outside a managed transaction', () => {
      const recorded: string[] = [];
      afterCommit(() => recorded.push('now'));
      expect(recorded).toEqual(['now']);
    });
  });
});
