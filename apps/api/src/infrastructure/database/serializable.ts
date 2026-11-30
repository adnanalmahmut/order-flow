import { ConflictException } from '@nestjs/common';
import { hasDatabaseCode } from './database-errors.js';
import type { Database, DatabaseTransaction } from './database.types.js';

export async function serializable<T>(
  db: Database,
  work: (tx: DatabaseTransaction) => Promise<T>,
): Promise<T> {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await db.transaction(work, { isolationLevel: 'serializable' });
    } catch (error) {
      if (
        !hasDatabaseCode(error, '40001') &&
        !hasDatabaseCode(error, '40P01')
      ) {
        throw error;
      }
    }
  }
  throw new ConflictException('Concurrent change; retry the request');
}
