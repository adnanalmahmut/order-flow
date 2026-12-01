import { ConflictException, Injectable } from '@nestjs/common';
import { InjectDrizzle } from '@nestjs/drizzle';
import { eq, sql } from 'drizzle-orm';
import { hasDatabaseCode } from '../../infrastructure/database/database-errors.js';
import type {
  Database,
  DatabaseExecutor,
  DatabaseTransaction,
} from '../../infrastructure/database/database.types.js';
import { user } from '../../infrastructure/database/schema/auth.schema.js';

export interface CustomerEligibility {
  id: string;
  emailVerified: boolean;
  banned: boolean | null;
  banExpires: Date | null;
  dbNow: Date;
}

@Injectable()
export class CheckoutRepository {
  constructor(@InjectDrizzle() private readonly db: Database) {}

  get executor(): DatabaseExecutor {
    return this.db;
  }

  async transaction<T>(
    work: (tx: DatabaseTransaction) => Promise<T>,
  ): Promise<T> {
    return this.db.transaction(work);
  }

  async transactionWithRetry<T>(
    work: (tx: DatabaseTransaction) => Promise<T>,
  ): Promise<T> {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        return await this.db.transaction(work);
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

  private async readDatabaseTime(executor: DatabaseExecutor): Promise<Date> {
    const [row] = await executor
      .select({ dbNow: sql<Date | string>`clock_timestamp()` })
      .from(sql`(select 1) as _clock`);
    if (!row) {
      throw new Error('Failed to read database timestamp');
    }
    return row.dbNow instanceof Date ? row.dbNow : new Date(row.dbNow);
  }

  async readCustomerEligibility(
    executor: DatabaseExecutor,
    userId: string,
    lockForShare = false,
  ): Promise<CustomerEligibility | null> {
    const query = executor
      .select({
        id: user.id,
        emailVerified: user.emailVerified,
        banned: user.banned,
        banExpires: user.banExpires,
      })
      .from(user)
      .where(eq(user.id, userId));

    const [row] = lockForShare ? await query.for('share') : await query;
    if (!row) return null;

    const dbNow = await this.readDatabaseTime(executor);

    return {
      id: row.id,
      emailVerified: row.emailVerified,
      banned: row.banned,
      banExpires: row.banExpires,
      dbNow,
    };
  }
}
