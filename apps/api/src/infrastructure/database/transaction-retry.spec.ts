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
