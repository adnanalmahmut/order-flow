import type { Database, DatabaseTransaction } from './database.types.js';
import { runTransactionWithRetry } from './transaction-retry.js';

export function serializable<T>(
  db: Database,
  work: (tx: DatabaseTransaction) => Promise<T>,
  scope = 'serializable',
): Promise<T> {
  return runTransactionWithRetry(db, work, {
    scope,
    isolationLevel: 'serializable',
    exhaustedMessage: 'Concurrent change; retry the request',
  });
}
