import { AsyncLocalStorage } from 'node:async_hooks';
import { ConflictException } from '@nestjs/common';
import { trace } from '@opentelemetry/api';
import { Metrics } from '../observability/telemetry.metrics.js';
import { SPAN, withSpan } from '../observability/telemetry.tracing.js';
import { hasDatabaseCode } from './database-errors.js';
import type { Database, DatabaseTransaction } from './database.types.js';

export type TransactionRetryReason = 'serialization_failure' | 'deadlock';

export interface TransactionRetryObserver {
  onRetry?(scope: string, reason: TransactionRetryReason): void;
  onExhausted?(scope: string, reason: TransactionRetryReason): void;
}

export interface TransactionRetryBackoffOptions {
  initialDelayMs: number;
  maxDelayMs: number;
}

export const DEFAULT_TRANSACTION_RETRY_BACKOFF: TransactionRetryBackoffOptions =
  {
    initialDelayMs: 10,
    maxDelayMs: 100,
  };

export interface TransactionRetryOptions {
  /** Bounded label for the owning module (e.g. `checkout`, `payments`). */
  scope: string;
  isolationLevel?: 'serializable';
  exhaustedMessage: string;
  maxAttempts?: number;
  /** Bounded exponential backoff with full jitter between attempts; `false` disables waiting. */
  backoff?: TransactionRetryBackoffOptions | false;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

/** Computes bounded exponential backoff with full jitter (`[0, cap]`) for retry `attempt` (1-based). */
export function computeTransactionRetryBackoffMs(
  attempt: number,
  backoff: TransactionRetryBackoffOptions,
  random: () => number = Math.random,
): number {
  if (backoff.initialDelayMs <= 0 || backoff.maxDelayMs <= 0) {
    return 0;
  }
  const exponent = Math.min(Math.max(attempt - 1, 0), 10);
  const cap = Math.min(
    backoff.maxDelayMs,
    backoff.initialDelayMs * 2 ** exponent,
  );
  const sample = Math.min(Math.max(random(), 0), 1);
  return Math.round(sample * cap);
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

const observers = new Set<TransactionRetryObserver>();

/** Callbacks deferred until the current transaction attempt commits. */
const commitCallbacks = new AsyncLocalStorage<Array<() => void>>();

/**
 * Runs `callback` after the enclosing `runTransactionWithRetry` attempt
 * commits; it is dropped if the attempt rolls back or is retried. Outside a
 * managed transaction it runs immediately. Used for telemetry that must only
 * count committed transitions; callbacks must not throw or perform I/O.
 */
export function afterCommit(callback: () => void): void {
  const pending = commitCallbacks.getStore();
  if (pending) {
    pending.push(callback);
    return;
  }
  runSafely(callback);
}

function runSafely(callback: () => void): void {
  try {
    callback();
  } catch {
    // Post-commit telemetry never affects the committed business outcome.
  }
}

/** Lets metrics subscribe to retry outcomes without coupling to callers. */
export function registerTransactionRetryObserver(
  observer: TransactionRetryObserver,
): () => void {
  observers.add(observer);
  return () => observers.delete(observer);
}

function retryReason(error: unknown): TransactionRetryReason | null {
  if (hasDatabaseCode(error, '40001')) return 'serialization_failure';
  if (hasDatabaseCode(error, '40P01')) return 'deadlock';
  return null;
}

function notify(
  method: keyof TransactionRetryObserver,
  scope: string,
  reason: TransactionRetryReason,
): void {
  for (const observer of observers) {
    try {
      observer[method]?.(scope, reason);
    } catch {
      // Observers are telemetry; they must never affect the transaction.
    }
  }
}

/**
 * Runs `work` in a transaction, retrying serialization failures (40001) and
 * deadlocks (40P01). Retry semantics are unchanged from the per-repository
 * loops this replaces. A `db.transaction` span is created only inside an
 * existing trace, so idle polling loops do not emit spans.
 */
export async function runTransactionWithRetry<T>(
  db: Database,
  work: (tx: DatabaseTransaction) => Promise<T>,
  options: TransactionRetryOptions,
): Promise<T> {
  const maxAttempts = options.maxAttempts ?? 3;
  const backoff =
    options.backoff === false
      ? null
      : (options.backoff ?? DEFAULT_TRANSACTION_RETRY_BACKOFF);
  const sleep = options.sleep ?? defaultSleep;
  const random = options.random ?? Math.random;
  const config = options.isolationLevel
    ? { isolationLevel: options.isolationLevel }
    : undefined;

  const attempt = async (
    onRetry: (
      attempt: number,
      reason: TransactionRetryReason,
      backoffMs: number,
    ) => void,
  ): Promise<T> => {
    let lastReason: TransactionRetryReason = 'serialization_failure';
    for (let index = 0; index < maxAttempts; index++) {
      const pending: Array<() => void> = [];
      try {
        const result = await commitCallbacks.run(pending, () =>
          db.transaction(work, config),
        );
        // A nested managed transaction defers to the outermost commit.
        const outer = commitCallbacks.getStore();
        if (outer) outer.push(...pending);
        else for (const callback of pending) runSafely(callback);
        return result;
      } catch (error) {
        const reason = retryReason(error);
        if (!reason) {
          throw error;
        }
        lastReason = reason;
        Metrics.dbTransactionRetried(options.scope, reason);
        notify('onRetry', options.scope, reason);
        const attemptNumber = index + 1;
        const hasMoreAttempts = attemptNumber < maxAttempts;
        const backoffMs =
          hasMoreAttempts && backoff
            ? computeTransactionRetryBackoffMs(attemptNumber, backoff, random)
            : 0;
        onRetry(attemptNumber, reason, backoffMs);
        // Wait outside the rolled-back transaction so no DB locks or pool connections are held.
        if (hasMoreAttempts && backoffMs > 0) {
          await sleep(backoffMs);
        }
      }
    }
    Metrics.dbTransactionExhausted(options.scope, lastReason);
    notify('onExhausted', options.scope, lastReason);
    throw new ConflictException(options.exhaustedMessage);
  };

  if (!trace.getActiveSpan()) {
    return attempt(() => undefined);
  }

  return withSpan(
    SPAN.dbTransaction,
    async (span) => {
      let retries = 0;
      const result = await attempt((attemptNumber, reason, backoffMs) => {
        retries += 1;
        span.addEvent('db.transaction.retry', {
          'orderflow.db.transaction.attempt': attemptNumber,
          'orderflow.db.transaction.retry_reason': reason,
          'orderflow.db.transaction.backoff_ms': backoffMs,
        });
      });
      span.setAttribute('orderflow.db.transaction.retries', retries);
      return result;
    },
    {
      attributes: {
        'db.system.name': 'postgresql',
        'orderflow.db.transaction.scope': options.scope,
        'orderflow.db.transaction.isolation':
          options.isolationLevel ?? 'read_committed',
      },
    },
  );
}
