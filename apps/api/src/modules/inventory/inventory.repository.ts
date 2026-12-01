import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { InjectDrizzle } from '@nestjs/drizzle';
import { and, desc, eq, inArray, lt, sql } from 'drizzle-orm';
import type { z } from 'zod';
import type {
  Database,
  DatabaseExecutor,
  DatabaseTransaction,
} from '../../infrastructure/database/database.types.js';
import { CatalogFacade } from '../catalog/catalog.facade.js';
import {
  inventoryItems as items,
  inventoryMovements as movements,
} from './inventory.tables.js';
import { InventoryException } from './inventory.exception.js';
import {
  MAX_STOCK,
  type adjustmentSchema,
  type inventoryQuery,
  type movementQuery,
} from './inventory.schemas.js';

type Stock = typeof items.$inferSelect;
type ProductKey = { id: string; organizationId: string; storeId: string };
function stock(product: ProductKey, row?: Stock) {
  const onHand = row?.onHand ?? 0,
    reserved = row?.reserved ?? 0;
  return {
    productId: product.id,
    organizationId: product.organizationId,
    storeId: product.storeId,
    onHand,
    reserved,
    available: onHand - reserved,
    version: row?.version ?? 0,
    updatedAt: row?.updatedAt.toISOString() ?? null,
  };
}
function movement(row: typeof movements.$inferSelect) {
  return { ...row, createdAt: row.createdAt.toISOString() };
}

@Injectable()
export class InventoryRepository {
  constructor(
    @InjectDrizzle() private readonly db: Database,
    private readonly catalog: CatalogFacade,
  ) {}
  async list(org: string, query: z.infer<typeof inventoryQuery>) {
    const page = await this.catalog.tenantProductPage(
      this.db,
      org,
      query.limit,
      query.cursor,
    );
    const ids = page.items.map((row) => row.id);
    const rows = ids.length
      ? await this.db
          .select()
          .from(items)
          .where(
            and(eq(items.organizationId, org), inArray(items.productId, ids)),
          )
      : [];
    const byId = new Map(rows.map((row) => [row.productId, row]));
    return { ...page, items: page.items.map((p) => stock(p, byId.get(p.id))) };
  }
  async read(org: string, id: string) {
    const product = await this.catalog.tenantProduct(this.db, org, id);
    const [row] = await this.db
      .select()
      .from(items)
      .where(and(eq(items.organizationId, org), eq(items.productId, id)));
    return stock(product, row);
  }
  async history(
    org: string,
    id: string,
    { cursor, limit }: z.infer<typeof movementQuery>,
  ) {
    await this.catalog.tenantProduct(this.db, org, id);
    const rows = await this.db
      .select()
      .from(movements)
      .where(
        and(
          eq(movements.organizationId, org),
          eq(movements.productId, id),
          cursor ? lt(movements.version, cursor) : undefined,
        ),
      )
      .orderBy(desc(movements.version))
      .limit(limit + 1);
    const entries = rows.slice(0, limit).map(movement);
    return {
      items: entries,
      nextCursor: rows.length > limit ? entries.at(-1)!.version : null,
    };
  }
  async available(executor: DatabaseExecutor, ids: readonly string[]) {
    if (ids.length > 100)
      throw new RangeError('Inventory batch exceeds 100 IDs.');
    if (!ids.length) return new Map<string, number>();
    const rows = await executor
      .select({
        id: items.productId,
        available: sql<number>`${items.onHand}-${items.reserved}`,
      })
      .from(items)
      .where(inArray(items.productId, [...ids]));
    const result = new Map(ids.map((id) => [id, 0]));
    for (const row of rows) result.set(row.id, row.available);
    return result;
  }
  async adjust(
    org: string,
    id: string,
    actor: string,
    input: z.infer<typeof adjustmentSchema>,
  ) {
    return this.db.transaction(async (tx) => {
      const product = await this.catalog.tenantProduct(tx, org, id);
      // A tenant operation ID spans products. Lock it before the inventory row on every request.
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${org + ':' + input.operationId}::text,0))`,
      );
      const [prior] = await tx
        .select()
        .from(movements)
        .where(
          and(
            eq(movements.organizationId, org),
            eq(movements.operationId, input.operationId),
          ),
        );
      const delta =
        input.type === 'increase' ? input.quantity : -input.quantity;
      if (prior) {
        if (
          prior.productId !== product.id ||
          prior.actorUserId !== actor ||
          prior.quantityChange !== delta ||
          prior.reason !== (input.reason ?? null)
        )
          throw new InventoryException('INVENTORY_OPERATION_CONFLICT');
        return { result: movement(prior), created: false };
      }
      const key = {
        productId: product.id,
        organizationId: org,
        storeId: product.storeId,
      };
      await tx.insert(items).values(key).onConflictDoNothing();
      const scope = and(eq(items.productId, id), eq(items.organizationId, org));
      const [row] = await tx.select().from(items).where(scope).for('update');
      if (!row) throw new InventoryException('INVENTORY_ADJUSTMENT_CONFLICT');
      const after = row.onHand + delta;
      if (
        after < row.reserved ||
        after > MAX_STOCK ||
        row.version === MAX_STOCK
      )
        throw new InventoryException('INVENTORY_ADJUSTMENT_CONFLICT');
      const version = row.version + 1;
      await tx
        .update(items)
        .set({ onHand: after, version, updatedAt: new Date() })
        .where(scope);
      const result = await this.insertMovement(tx, {
        ...key,
        id: randomUUID(),
        operationId: input.operationId,
        type: input.type,
        quantityChange: delta,
        beforeQuantity: row.onHand,
        afterQuantity: after,
        version,
        actorUserId: actor,
        reason: input.reason ?? null,
      });
      return { result: movement(result), created: true };
    });
  }
  async insertMovement(
    tx: DatabaseTransaction,
    values: typeof movements.$inferInsert,
  ) {
    const [row] = await tx.insert(movements).values(values).returning();
    return row!;
  }
}
