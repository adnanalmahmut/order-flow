import { Injectable } from '@nestjs/common';
import { InjectDrizzle } from '@nestjs/drizzle';
import { and, asc, desc, eq, inArray, lt, type SQL } from 'drizzle-orm';
import type { z } from 'zod';
import type {
  Database,
  DatabaseTransaction,
} from '../../infrastructure/database/database.types.js';
import { stores } from './stores.tables.js';
import {
  StoreNotFoundException,
  StoreTransitionException,
} from './stores.exception.js';
import type { storePageQuery, storeProfileSchema } from './stores.schemas.js';

@Injectable()
export class StoresRepository {
  directory(executor: Pick<Database, 'select'>) {
    return executor
      .select({
        id: stores.id,
        organizationId: stores.organizationId,
        name: stores.name,
        slug: stores.slug,
        status: stores.status,
      })
      .from(stores)
      .as('store_directory');
  }

  constructor(@InjectDrizzle() private readonly db: Database) {}
  async list(query: z.infer<typeof storePageQuery>, publicOnly: boolean) {
    const rows = await this.db
      .select()
      .from(stores)
      .where(
        and(
          publicOnly ? eq(stores.status, 'active') : undefined,
          query.cursor ? lt(stores.id, query.cursor) : undefined,
        ),
      )
      .orderBy(desc(stores.id))
      .limit(query.limit + 1);
    const items = rows.slice(0, query.limit);
    return {
      items,
      nextCursor: rows.length > query.limit ? items.at(-1)!.id : null,
    };
  }
  private async find(condition: SQL) {
    const [row] = await this.db.select().from(stores).where(condition);
    if (!row) throw new StoreNotFoundException();
    return row;
  }
  publicBySlug(slug: string) {
    return this.find(and(eq(stores.slug, slug), eq(stores.status, 'active'))!);
  }
  byId(id: string) {
    return this.find(eq(stores.id, id));
  }
  byOrganization(organizationId: string) {
    return this.find(eq(stores.organizationId, organizationId));
  }
  async updateProfile(
    organizationId: string,
    fields: z.infer<typeof storeProfileSchema>,
  ) {
    const [row] = await this.db
      .update(stores)
      .set({ ...fields, updatedAt: new Date() })
      .where(eq(stores.organizationId, organizationId))
      .returning();
    if (!row) throw new StoreNotFoundException();
    return row;
  }
  publish(organizationId: string, ownerId: string) {
    return this.transition(
      and(
        eq(stores.organizationId, organizationId),
        eq(stores.ownerUserId, ownerId),
      )!,
      'draft',
      'active',
    );
  }
  suspend(id: string) {
    return this.transition(eq(stores.id, id), 'active', 'suspended');
  }
  reactivate(id: string) {
    return this.transition(eq(stores.id, id), 'suspended', 'active');
  }
  private async transition(
    scope: SQL,
    from: typeof stores.$inferSelect.status,
    to: typeof stores.$inferSelect.status,
  ) {
    const [row] = await this.db
      .update(stores)
      .set({ status: to, updatedAt: new Date() })
      .where(and(scope, eq(stores.status, from)))
      .returning();
    if (row) return row;
    await this.find(scope);
    throw new StoreTransitionException();
  }
  async provisionedIdentity(tx: DatabaseTransaction, id: string) {
    const [row] = await tx
      .select({
        id: stores.id,
        organizationId: stores.organizationId,
        slug: stores.slug,
      })
      .from(stores)
      .where(eq(stores.id, id));
    if (!row) throw new StoreNotFoundException();
    return row;
  }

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

  async lockByIdsForCheckout(tx: DatabaseTransaction, ids: readonly string[]) {
    const uniqueSorted = [...new Set(ids.map((id) => id.toLowerCase()))].sort(
      (a, b) => (a < b ? -1 : a > b ? 1 : 0),
    );
    if (uniqueSorted.length > 100) {
      throw new RangeError('Store batch exceeds 100 IDs.');
    }
    if (!uniqueSorted.length) return [];
    return tx
      .select({
        id: stores.id,
        organizationId: stores.organizationId,
        name: stores.name,
        slug: stores.slug,
        status: stores.status,
        currency: stores.currency,
      })
      .from(stores)
      .where(inArray(stores.id, uniqueSorted))
      .orderBy(asc(stores.id))
      .for('share');
  }
}
