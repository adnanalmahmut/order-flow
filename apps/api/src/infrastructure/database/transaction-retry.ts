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

export interface TransactionRetryOptions {
  /** Bounded label for the owning module (e.g. `checkout`, `payments`). */
  scope: string;
  isolationLevel?: 'serializable';
  exhaustedMessage: string;
  maxAttempts?: number;
}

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
  const config = options.isolationLevel
    ? { isolationLevel: options.isolationLevel }
    : undefined;

  const attempt = async (
    onRetry: (attempt: number, reason: TransactionRetryReason) => void,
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
        onRetry(index + 1, reason);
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
      const result = await attempt((attemptNumber, reason) => {
        retries += 1;
        span.addEvent('db.transaction.retry', {
          'orderflow.db.transaction.attempt': attemptNumber,
          'orderflow.db.transaction.retry_reason': reason,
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
