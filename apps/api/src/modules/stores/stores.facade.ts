import { Injectable } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import type { DatabaseTransaction } from '../../infrastructure/database/database.types.js';
import { stores } from './stores.tables.js';

@Injectable()
export class StoresFacade {
  async hasStore(tx: DatabaseTransaction, ownerUserId: string) {
    const rows = await tx
      .select({ id: stores.id })
      .from(stores)
      .where(eq(stores.ownerUserId, ownerUserId))
      .limit(1);
    return rows.length > 0;
  }

  async createDraft(
    tx: DatabaseTransaction,
    values: Pick<
      typeof stores.$inferInsert,
      'id' | 'organizationId' | 'ownerUserId' | 'name' | 'slug' | 'description'
    >,
  ) {
    await tx.insert(stores).values(values);
  }
}
