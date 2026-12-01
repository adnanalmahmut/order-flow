import { ConflictException } from '@nestjs/common';
import { trace } from '@opentelemetry/api';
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
      try {
        return await db.transaction(work, config);
      } catch (error) {
        const reason = retryReason(error);
        if (!reason) {
          throw error;
        }
        lastReason = reason;
        notify('onRetry', options.scope, reason);
        onRetry(index + 1, reason);
      }
    }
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
