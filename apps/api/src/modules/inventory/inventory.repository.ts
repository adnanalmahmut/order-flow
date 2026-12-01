import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { InjectDrizzle } from '@nestjs/drizzle';
import { and, asc, desc, eq, inArray, lt, or, sql } from 'drizzle-orm';
import type { z } from 'zod';
import { hasDatabaseCode } from '../../infrastructure/database/database-errors.js';
import type {
  Database,
  DatabaseExecutor,
  DatabaseTransaction,
} from '../../infrastructure/database/database.types.js';
import { CatalogFacade } from '../catalog/catalog.facade.js';
import type {
  ReservationSummary,
  ReservationTransitionResult,
  ReserveBatchInput,
  StockCheckItemInput,
} from './inventory.contract.js';
import { InventoryException } from './inventory.exception.js';
import {
  MAX_STOCK,
  type adjustmentSchema,
  type inventoryQuery,
  type movementQuery,
} from './inventory.schemas.js';
import {
  inventoryItems as items,
  inventoryMovements as movements,
  inventoryReservationEvents as reservationEvents,
  inventoryReservations as reservations,
} from './inventory.tables.js';

type Stock = typeof items.$inferSelect;
type ReservationRow = typeof reservations.$inferSelect;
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

function mapReservation(row: ReservationRow): ReservationSummary {
  return {
    id: row.id,
    orderItemId: row.orderItemId,
    checkoutId: row.checkoutId,
    productId: row.productId,
    organizationId: row.organizationId,
    storeId: row.storeId,
    reservedQuantity: row.reservedQuantity,
    status: row.status,
    createdAt: row.createdAt.toISOString(),
    releasedAt: row.releasedAt?.toISOString() ?? null,
    consumedAt: row.consumedAt?.toISOString() ?? null,
  };
}

export function sortItemsByProductId<T extends { productId: string }>(
  input: readonly T[],
): T[] {
  return [...input].sort((a, b) => {
    const left = a.productId.toLowerCase();
    const right = b.productId.toLowerCase();
    return left < right ? -1 : left > right ? 1 : 0;
  });
}

function validateStockBatch<T extends StockCheckItemInput>(
  input: readonly T[],
): T[] {
  if (input.length === 0) {
    throw new RangeError('Inventory reservation batch cannot be empty.');
  }
  if (input.length > 100) {
    throw new RangeError('Inventory batch exceeds 100 IDs.');
  }
  const seenProducts = new Set<string>();
  const normalized: T[] = [];
  for (const item of input) {
    const productId = item.productId.toLowerCase();
    if (seenProducts.has(productId)) {
      throw new RangeError('Duplicate product ID in inventory batch.');
    }
    seenProducts.add(productId);
    if (
      !Number.isInteger(item.quantity) ||
      item.quantity < 1 ||
      item.quantity > 99
    ) {
      throw new RangeError('Reservation quantity must be between 1 and 99.');
    }
    normalized.push({
      ...item,
      productId,
      storeId: item.storeId.toLowerCase(),
    });
  }
  return sortItemsByProductId(normalized);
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

  async lockAndCheckAvailability(
    tx: DatabaseTransaction,
    batch: readonly StockCheckItemInput[],
  ): Promise<Map<string, Stock>> {
    const sorted = validateStockBatch(batch);
    const productIds = sorted.map((item) => item.productId);
    // Always acquire inventory_items row locks in ascending product_id order.
    const lockedRows = await tx
      .select()
      .from(items)
      .where(inArray(items.productId, productIds))
      .orderBy(asc(items.productId))
      .for('update');

    const byProductId = new Map(lockedRows.map((row) => [row.productId, row]));

    for (const item of sorted) {
      const row = byProductId.get(item.productId);
      if (!row) {
        throw new InventoryException('INVENTORY_INSUFFICIENT_STOCK');
      }
      if (
        row.organizationId !== item.organizationId ||
        row.storeId !== item.storeId
      ) {
        throw new InventoryException('INVENTORY_RESERVATION_CONFLICT');
      }
      if (row.onHand - row.reserved < item.quantity) {
        throw new InventoryException('INVENTORY_INSUFFICIENT_STOCK');
      }
      if (row.version >= MAX_STOCK) {
        throw new InventoryException('INVENTORY_ADJUSTMENT_CONFLICT');
      }
    }

    return byProductId;
  }

  async reserveForCheckout(
    tx: DatabaseTransaction,
    input: ReserveBatchInput,
  ): Promise<ReservationSummary[]> {
    const checkoutId = input.checkoutId.toLowerCase();
    const sorted = validateStockBatch(input.items);

    const seenOrderItems = new Set<string>();
    const normalizedItems = sorted.map((item) => {
      const orderItemId = item.orderItemId.toLowerCase();
      if (seenOrderItems.has(orderItemId)) {
        throw new RangeError('Duplicate orderItemId in reservation batch.');
      }
      seenOrderItems.add(orderItemId);
      return { ...item, orderItemId };
    });

    const existing = await tx
      .select({ id: reservations.id })
      .from(reservations)
      .where(
        or(
          eq(reservations.checkoutId, checkoutId),
          inArray(
            reservations.orderItemId,
            normalizedItems.map((item) => item.orderItemId),
          ),
        ),
      )
      .orderBy(asc(reservations.productId))
      .for('update');

    if (existing.length > 0) {
      throw new InventoryException('INVENTORY_RESERVATION_CONFLICT');
    }

    const lockedByProduct = await this.lockAndCheckAvailability(
      tx,
      normalizedItems,
    );
    const now = await this.readDatabaseTime(tx);
    const createdReservations: ReservationRow[] = [];

    try {
      for (const item of normalizedItems) {
        const current = lockedByProduct.get(item.productId)!;
        const nextReserved = current.reserved + item.quantity;
        const nextVersion = current.version + 1;

        const [updated] = await tx
          .update(items)
          .set({
            reserved: nextReserved,
            version: nextVersion,
            updatedAt: now,
          })
          .where(
            and(
              eq(items.productId, item.productId),
              eq(items.organizationId, item.organizationId),
              eq(items.storeId, item.storeId),
              sql`${items.onHand} - ${items.reserved} >= ${item.quantity}`,
              lt(items.version, MAX_STOCK),
            ),
          )
          .returning();

        if (!updated) {
          throw new InventoryException('INVENTORY_INSUFFICIENT_STOCK');
        }

        const reservationId = randomUUID();
        const [reservationRow] = await tx
          .insert(reservations)
          .values({
            id: reservationId,
            orderItemId: item.orderItemId,
            checkoutId,
            productId: item.productId,
            organizationId: item.organizationId,
            storeId: item.storeId,
            reservedQuantity: item.quantity,
            status: 'held',
            createdAt: now,
            releasedAt: null,
            consumedAt: null,
          })
          .returning();

        await this.insertReservationEvent(tx, {
          id: randomUUID(),
          reservationId,
          checkoutId,
          productId: item.productId,
          organizationId: item.organizationId,
          storeId: item.storeId,
          eventType: 'reserved',
          quantity: item.quantity,
          beforeOnHand: current.onHand,
          afterOnHand: current.onHand,
          beforeReserved: current.reserved,
          afterReserved: nextReserved,
          inventoryVersion: nextVersion,
          actorUserId: input.actorUserId ?? null,
          createdAt: now,
        });

        createdReservations.push(reservationRow!);
      }
    } catch (error) {
      if (hasDatabaseCode(error, '23505')) {
        throw new InventoryException('INVENTORY_RESERVATION_CONFLICT');
      }
      throw error;
    }

    return createdReservations.map(mapReservation);
  }

  releaseForCheckout(
    tx: DatabaseTransaction,
    checkoutId: string,
    actorUserId: string | null = null,
  ): Promise<ReservationTransitionResult> {
    return this.transitionReservations(tx, checkoutId, 'released', actorUserId);
  }

  consumeForCheckout(
    tx: DatabaseTransaction,
    checkoutId: string,
    actorUserId: string | null = null,
  ): Promise<ReservationTransitionResult> {
    return this.transitionReservations(tx, checkoutId, 'consumed', actorUserId);
  }

  private async transitionReservations(
    tx: DatabaseTransaction,
    checkoutId: string,
    targetStatus: 'released' | 'consumed',
    actorUserId: string | null,
  ): Promise<ReservationTransitionResult> {
    const normalizedCheckoutId = checkoutId.toLowerCase();
    // Lock reservations first in deterministic product_id order before locking inventory_items.
    const lockedReservations = await tx
      .select()
      .from(reservations)
      .where(eq(reservations.checkoutId, normalizedCheckoutId))
      .orderBy(asc(reservations.productId))
      .for('update');

    if (lockedReservations.length === 0) {
      throw new InventoryException('INVENTORY_RESERVATION_CONFLICT');
    }

    if (lockedReservations.every((row) => row.status === targetStatus)) {
      return {
        checkoutId: normalizedCheckoutId,
        status: targetStatus,
        changed: false,
        reservations: lockedReservations.map(mapReservation),
      };
    }

    if (lockedReservations.some((row) => row.status !== 'held')) {
      throw new InventoryException('INVENTORY_RESERVATION_CONFLICT');
    }

    const productIds = lockedReservations.map((row) => row.productId);
    const lockedStocks = await tx
      .select()
      .from(items)
      .where(inArray(items.productId, productIds))
      .orderBy(asc(items.productId))
      .for('update');

    const stockByProduct = new Map(
      lockedStocks.map((row) => [row.productId, row]),
    );
    const now = await this.readDatabaseTime(tx);
    const updatedReservations: ReservationRow[] = [];

    for (const res of lockedReservations) {
      const current = stockByProduct.get(res.productId);
      if (
        !current ||
        current.organizationId !== res.organizationId ||
        current.storeId !== res.storeId ||
        current.reserved < res.reservedQuantity ||
        (targetStatus === 'consumed' &&
          current.onHand < res.reservedQuantity) ||
        current.version >= MAX_STOCK
      ) {
        throw new InventoryException('INVENTORY_RESERVATION_CONFLICT');
      }

      const nextOnHand =
        targetStatus === 'consumed'
          ? current.onHand - res.reservedQuantity
          : current.onHand;
      const nextReserved = current.reserved - res.reservedQuantity;
      const nextVersion = current.version + 1;

      await tx
        .update(items)
        .set({
          onHand: nextOnHand,
          reserved: nextReserved,
          version: nextVersion,
          updatedAt: now,
        })
        .where(
          and(
            eq(items.productId, res.productId),
            eq(items.organizationId, res.organizationId),
            eq(items.storeId, res.storeId),
          ),
        );

      const [updatedRes] = await tx
        .update(reservations)
        .set({
          status: targetStatus,
          releasedAt: targetStatus === 'released' ? now : null,
          consumedAt: targetStatus === 'consumed' ? now : null,
        })
        .where(
          and(eq(reservations.id, res.id), eq(reservations.status, 'held')),
        )
        .returning();

      if (!updatedRes) {
        throw new InventoryException('INVENTORY_RESERVATION_CONFLICT');
      }

      await this.insertReservationEvent(tx, {
        id: randomUUID(),
        reservationId: res.id,
        checkoutId: normalizedCheckoutId,
        productId: res.productId,
        organizationId: res.organizationId,
        storeId: res.storeId,
        eventType: targetStatus,
        quantity: res.reservedQuantity,
        beforeOnHand: current.onHand,
        afterOnHand: nextOnHand,
        beforeReserved: current.reserved,
        afterReserved: nextReserved,
        inventoryVersion: nextVersion,
        actorUserId,
        createdAt: now,
      });

      updatedReservations.push(updatedRes);
    }

    return {
      checkoutId: normalizedCheckoutId,
      status: targetStatus,
      changed: true,
      reservations: updatedReservations.map(mapReservation),
    };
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

  async insertReservationEvent(
    tx: DatabaseTransaction,
    values: typeof reservationEvents.$inferInsert,
  ) {
    const [row] = await tx.insert(reservationEvents).values(values).returning();
    return row!;
  }

  private async readDatabaseTime(executor: DatabaseExecutor): Promise<Date> {
    const [row] = await executor
      .select({ dbNow: sql<Date | string>`clock_timestamp()` })
      .from(sql`(select 1) as _clock`);
    if (!row) throw new Error('Failed to read database timestamp');
    return row.dbNow instanceof Date ? row.dbNow : new Date(row.dbNow);
  }
}
