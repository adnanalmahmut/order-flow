import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { InjectDrizzle } from '@nestjs/drizzle';
import { and, asc, desc, eq, gt, inArray, notInArray, sql } from 'drizzle-orm';
import type { z } from 'zod';
import type {
  Database,
  DatabaseExecutor,
  DatabaseTransaction,
} from '../../infrastructure/database/database.types.js';
import type {
  CheckoutDetail,
  CheckoutTerminalStatus,
  CreatePendingCheckoutInput,
  LockedCheckout,
  OrderItemSnapshot,
  StoreOrderDetail,
} from './orders.contract.js';
import { OrdersException } from './orders.exception.js';
import {
  MAX_ITEM_QUANTITY,
  MAX_ORDER_AMOUNT_MINOR,
  MAX_UNIT_PRICE_MINOR,
  type orderListQuerySchema,
} from './orders.schemas.js';
import { checkouts, orderItems, storeOrders } from './orders.tables.js';

type CheckoutRow = typeof checkouts.$inferSelect;
type StoreOrderRow = typeof storeOrders.$inferSelect;
type OrderItemRow = typeof orderItems.$inferSelect;
type OrderQuery = z.infer<typeof orderListQuerySchema>;

function toDate(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value);
}

function mapOrderItem(row: OrderItemRow): OrderItemSnapshot {
  return {
    id: row.id,
    storeOrderId: row.storeOrderId,
    checkoutId: row.checkoutId,
    organizationId: row.organizationId,
    storeId: row.storeId,
    productId: row.productId,
    productNameSnapshot: row.productNameSnapshot,
    skuSnapshot: row.skuSnapshot,
    unitPriceMinor: row.unitPriceMinor,
    quantity: row.quantity,
    lineTotalMinor: row.lineTotalMinor,
    createdAt: row.createdAt.toISOString(),
  };
}

function mapLockedCheckout(
  row: CheckoutRow & { dbNow: Date | string },
): LockedCheckout {
  return {
    id: row.id,
    customerUserId: row.customerUserId,
    sourceCartId: row.sourceCartId,
    sourceCartRevision: row.sourceCartRevision,
    idempotencyKey: row.idempotencyKey,
    requestFingerprint: row.requestFingerprint,
    status: row.status,
    totalAmountMinor: row.totalAmountMinor,
    currency: 'USD',
    reservationExpiresAt: row.reservationExpiresAt,
    confirmedAt: row.confirmedAt,
    cancelledAt: row.cancelledAt,
    expiredAt: row.expiredAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    dbNow: toDate(row.dbNow),
  };
}

export function validatePendingCheckoutAmounts(
  input: CreatePendingCheckoutInput,
): { totalAmountMinor: number } {
  if (input.currency !== 'USD') {
    throw new RangeError('Only USD currency is supported');
  }
  if (
    !Number.isInteger(input.sourceCartRevision) ||
    input.sourceCartRevision < 1
  ) {
    throw new RangeError('Source cart revision must be a positive integer');
  }
  if (input.storeOrders.length === 0) {
    throw new RangeError('Checkout must contain at least one store order');
  }

  const seenStores = new Set<string>();
  let totalMinor = 0n;

  for (const storeOrder of input.storeOrders) {
    if (seenStores.has(storeOrder.storeId)) {
      throw new RangeError('Duplicate store order in checkout');
    }
    seenStores.add(storeOrder.storeId);

    if (storeOrder.items.length === 0) {
      throw new RangeError('Store order must contain at least one item');
    }

    const seenProducts = new Set<string>();
    let subtotalMinor = 0n;

    for (const item of storeOrder.items) {
      if (seenProducts.has(item.productId)) {
        throw new RangeError('Duplicate product within store order');
      }
      seenProducts.add(item.productId);

      if (
        !Number.isInteger(item.unitPriceMinor) ||
        item.unitPriceMinor < 1 ||
        item.unitPriceMinor > MAX_UNIT_PRICE_MINOR
      ) {
        throw new RangeError('Item unit price out of bounds');
      }
      if (
        !Number.isInteger(item.quantity) ||
        item.quantity < 1 ||
        item.quantity > MAX_ITEM_QUANTITY
      ) {
        throw new RangeError('Item quantity out of bounds');
      }

      const expectedLine = BigInt(item.unitPriceMinor) * BigInt(item.quantity);
      if (
        !Number.isSafeInteger(item.lineTotalMinor) ||
        BigInt(item.lineTotalMinor) !== expectedLine
      ) {
        throw new RangeError(
          'Line total does not match unitPriceMinor * quantity',
        );
      }
      subtotalMinor += expectedLine;
    }

    if (
      subtotalMinor > BigInt(MAX_ORDER_AMOUNT_MINOR) ||
      !Number.isSafeInteger(storeOrder.subtotalMinor) ||
      BigInt(storeOrder.subtotalMinor) !== subtotalMinor
    ) {
      throw new RangeError('Store subtotal does not match sum of line totals');
    }

    totalMinor += subtotalMinor;
  }

  if (
    totalMinor < 1n ||
    totalMinor > BigInt(MAX_ORDER_AMOUNT_MINOR) ||
    !Number.isSafeInteger(input.totalAmountMinor) ||
    BigInt(input.totalAmountMinor) !== totalMinor
  ) {
    throw new RangeError(
      'Checkout total does not match sum of store subtotals',
    );
  }

  return { totalAmountMinor: Number(totalMinor) };
}

@Injectable()
export class OrdersRepository {
  constructor(@InjectDrizzle() private readonly db: Database) {}

  async readDatabaseTime(executor: DatabaseExecutor): Promise<Date> {
    const [row] = await executor
      .select({ dbNow: sql<Date | string>`clock_timestamp()` })
      .from(sql`(select 1) as _clock`);
    if (!row) throw new Error('Failed to read database timestamp');
    return toDate(row.dbNow);
  }

  async insertPendingCheckout(
    tx: DatabaseTransaction,
    input: CreatePendingCheckoutInput,
  ): Promise<CheckoutDetail> {
    validatePendingCheckoutAmounts(input);

    const checkoutId = input.id ?? randomUUID();
    const createdAt = input.createdAt ?? (await this.readDatabaseTime(tx));
    if (input.reservationExpiresAt <= createdAt) {
      throw new RangeError('Reservation deadline must be after creation time');
    }

    const [checkoutRow] = await tx
      .insert(checkouts)
      .values({
        id: checkoutId,
        customerUserId: input.customerUserId,
        sourceCartId: input.sourceCartId,
        sourceCartRevision: input.sourceCartRevision,
        idempotencyKey: input.idempotencyKey.toLowerCase(),
        requestFingerprint: input.requestFingerprint,
        status: 'pending_payment',
        totalAmountMinor: input.totalAmountMinor,
        currency: 'USD',
        reservationExpiresAt: input.reservationExpiresAt,
        confirmedAt: null,
        cancelledAt: null,
        expiredAt: null,
        createdAt,
        updatedAt: createdAt,
      })
      .returning();

    const sortedStores = [...input.storeOrders].sort((a, b) =>
      a.storeId.localeCompare(b.storeId),
    );
    const storeOrderValues: Array<typeof storeOrders.$inferInsert> = [];
    const orderItemValues: Array<typeof orderItems.$inferInsert> = [];

    for (const store of sortedStores) {
      const storeOrderId = randomUUID();
      storeOrderValues.push({
        id: storeOrderId,
        checkoutId,
        organizationId: store.organizationId,
        storeId: store.storeId,
        storeNameSnapshot: store.storeNameSnapshot,
        storeSlugSnapshot: store.storeSlugSnapshot,
        subtotalMinor: store.subtotalMinor,
        currency: 'USD',
        createdAt,
      });

      const sortedItems = [...store.items].sort((a, b) =>
        a.productId.localeCompare(b.productId),
      );
      for (const item of sortedItems) {
        orderItemValues.push({
          id: randomUUID(),
          storeOrderId,
          checkoutId,
          organizationId: store.organizationId,
          storeId: store.storeId,
          productId: item.productId,
          productNameSnapshot: item.productNameSnapshot,
          skuSnapshot: item.skuSnapshot,
          unitPriceMinor: item.unitPriceMinor,
          quantity: item.quantity,
          lineTotalMinor: item.lineTotalMinor,
          createdAt,
        });
      }
    }

    const insertedStores = await tx
      .insert(storeOrders)
      .values(storeOrderValues)
      .returning();
    const insertedItems = await tx
      .insert(orderItems)
      .values(orderItemValues)
      .returning();

    return this.assembleCheckoutDetail(
      checkoutRow!,
      insertedStores,
      insertedItems,
    );
  }

  async findByIdempotencyKey(
    executor: DatabaseExecutor,
    customerUserId: string,
    idempotencyKey: string,
  ): Promise<CheckoutDetail | null> {
    const [row] = await executor
      .select()
      .from(checkouts)
      .where(
        and(
          eq(checkouts.customerUserId, customerUserId),
          eq(checkouts.idempotencyKey, idempotencyKey.toLowerCase()),
        ),
      );
    if (!row) return null;
    return (await this.hydrateCheckouts(executor, [row]))[0]!;
  }

  async lockCheckout(
    tx: DatabaseTransaction,
    checkoutId: string,
  ): Promise<LockedCheckout | null> {
    const [row] = await tx
      .select()
      .from(checkouts)
      .where(eq(checkouts.id, checkoutId))
      .for('update');
    if (!row) return null;
    const dbNow = await this.readDatabaseTime(tx);
    return mapLockedCheckout({ ...row, dbNow });
  }

  async lockNextExpiredPending(
    tx: DatabaseTransaction,
    excludeIds: readonly string[] = [],
  ): Promise<LockedCheckout | null> {
    const [row] = await tx
      .select()
      .from(checkouts)
      .where(
        and(
          eq(checkouts.status, 'pending_payment'),
          sql`${checkouts.reservationExpiresAt} <= clock_timestamp()`,
          excludeIds.length
            ? notInArray(checkouts.id, [...excludeIds])
            : undefined,
        ),
      )
      .orderBy(asc(checkouts.reservationExpiresAt), asc(checkouts.id))
      .limit(1)
      .for('update', { skipLocked: true });
    if (!row) return null;
    const dbNow = await this.readDatabaseTime(tx);
    return mapLockedCheckout({ ...row, dbNow });
  }

  async readOrderItems(
    executor: DatabaseExecutor,
    checkoutId: string,
  ): Promise<OrderItemSnapshot[]> {
    const rows = await executor
      .select()
      .from(orderItems)
      .where(eq(orderItems.checkoutId, checkoutId))
      .orderBy(asc(orderItems.productId), asc(orderItems.id));
    return rows.map(mapOrderItem);
  }

  async readCheckoutDetail(
    executor: DatabaseExecutor,
    checkoutId: string,
  ): Promise<CheckoutDetail | null> {
    const [row] = await executor
      .select()
      .from(checkouts)
      .where(eq(checkouts.id, checkoutId));
    if (!row) return null;
    return (await this.hydrateCheckouts(executor, [row]))[0]!;
  }

  async transitionStatus(
    tx: DatabaseTransaction,
    checkoutId: string,
    toStatus: CheckoutTerminalStatus,
    at: Date,
  ): Promise<CheckoutDetail> {
    const timestamps =
      toStatus === 'confirmed'
        ? { confirmedAt: at, cancelledAt: null, expiredAt: null }
        : toStatus === 'cancelled'
          ? { confirmedAt: null, cancelledAt: at, expiredAt: null }
          : { confirmedAt: null, cancelledAt: null, expiredAt: at };

    const [updated] = await tx
      .update(checkouts)
      .set({
        status: toStatus,
        ...timestamps,
        updatedAt: at,
      })
      .where(
        and(
          eq(checkouts.id, checkoutId),
          eq(checkouts.status, 'pending_payment'),
          ...(toStatus === 'confirmed'
            ? [
                gt(checkouts.reservationExpiresAt, at),
                sql`${checkouts.reservationExpiresAt} > clock_timestamp()`,
              ]
            : []),
        ),
      )
      .returning();

    if (!updated) {
      const [exists] = await tx
        .select({ id: checkouts.id })
        .from(checkouts)
        .where(eq(checkouts.id, checkoutId));
      if (!exists) throw new OrdersException('CHECKOUT_NOT_FOUND');
      throw new OrdersException('ORDER_INVALID_TRANSITION');
    }

    return (await this.hydrateCheckouts(tx, [updated]))[0]!;
  }

  async listCustomerCheckouts(customerUserId: string, query: OrderQuery) {
    return this.listCheckouts(query, customerUserId);
  }

  async readCustomerCheckout(customerUserId: string, checkoutId: string) {
    const [row] = await this.db
      .select()
      .from(checkouts)
      .where(
        and(
          eq(checkouts.id, checkoutId),
          eq(checkouts.customerUserId, customerUserId),
        ),
      );
    if (!row) throw new OrdersException('CHECKOUT_NOT_FOUND');
    return (await this.hydrateCheckouts(this.db, [row]))[0]!;
  }

  async listAdminCheckouts(query: OrderQuery) {
    return this.listCheckouts(query);
  }

  async readAdminCheckout(checkoutId: string) {
    const [row] = await this.db
      .select()
      .from(checkouts)
      .where(eq(checkouts.id, checkoutId));
    if (!row) throw new OrdersException('CHECKOUT_NOT_FOUND');
    return (await this.hydrateCheckouts(this.db, [row]))[0]!;
  }

  private mapMerchantOrderEntry(
    storeOrder: StoreOrderRow,
    meta: {
      status: CheckoutRow['status'];
      reservationExpiresAt: Date;
      confirmedAt: Date | null;
      cancelledAt: Date | null;
      expiredAt: Date | null;
    },
    items: OrderItemSnapshot[],
  ) {
    return {
      id: storeOrder.id,
      checkoutId: storeOrder.checkoutId,
      organizationId: storeOrder.organizationId,
      storeId: storeOrder.storeId,
      storeNameSnapshot: storeOrder.storeNameSnapshot,
      storeSlugSnapshot: storeOrder.storeSlugSnapshot,
      status: meta.status,
      subtotalMinor: storeOrder.subtotalMinor,
      currency: 'USD' as const,
      reservationExpiresAt: meta.reservationExpiresAt.toISOString(),
      confirmedAt: meta.confirmedAt?.toISOString() ?? null,
      cancelledAt: meta.cancelledAt?.toISOString() ?? null,
      expiredAt: meta.expiredAt?.toISOString() ?? null,
      createdAt: storeOrder.createdAt.toISOString(),
      items,
    };
  }

  async listMerchantOrders(organizationId: string, query: OrderQuery) {
    const anchor = query.cursor
      ? this.db
          .select({ createdAt: storeOrders.createdAt })
          .from(storeOrders)
          .where(
            and(
              eq(storeOrders.id, query.cursor),
              eq(storeOrders.organizationId, organizationId),
            ),
          )
      : undefined;

    if (!query.status) {
      // Paginate store_orders via (organization_id, created_at DESC, id DESC) before hydrating checkouts
      // by primary key so PostgreSQL avoids hash-joining/scanning unpaginated checkouts.
      const storeRows = await this.db
        .select()
        .from(storeOrders)
        .where(
          and(
            eq(storeOrders.organizationId, organizationId),
            anchor
              ? sql`(${storeOrders.createdAt}, ${storeOrders.id}) < (${anchor}, ${query.cursor}::uuid)`
              : undefined,
          ),
        )
        .orderBy(desc(storeOrders.createdAt), desc(storeOrders.id))
        .limit(query.limit + 1);

      const pageRows = storeRows.slice(0, query.limit);
      if (!pageRows.length) {
        return { items: [], nextCursor: null };
      }

      const checkoutIds = [...new Set(pageRows.map((row) => row.checkoutId))];
      const [checkoutRows, itemsByStoreOrder] = await Promise.all([
        this.db
          .select({
            id: checkouts.id,
            status: checkouts.status,
            reservationExpiresAt: checkouts.reservationExpiresAt,
            confirmedAt: checkouts.confirmedAt,
            cancelledAt: checkouts.cancelledAt,
            expiredAt: checkouts.expiredAt,
          })
          .from(checkouts)
          .where(inArray(checkouts.id, checkoutIds)),
        this.loadItemsByStoreOrder(
          this.db,
          pageRows.map((entry) => entry.id),
        ),
      ]);

      const checkoutsById = new Map(checkoutRows.map((row) => [row.id, row]));
      const items = pageRows.map((storeOrder) =>
        this.mapMerchantOrderEntry(
          storeOrder,
          checkoutsById.get(storeOrder.checkoutId)!,
          itemsByStoreOrder.get(storeOrder.id) ?? [],
        ),
      );

      return {
        items,
        nextCursor: storeRows.length > query.limit ? items.at(-1)!.id : null,
      };
    }

    const rows = await this.db
      .select({
        storeOrder: storeOrders,
        status: checkouts.status,
        reservationExpiresAt: checkouts.reservationExpiresAt,
        confirmedAt: checkouts.confirmedAt,
        cancelledAt: checkouts.cancelledAt,
        expiredAt: checkouts.expiredAt,
      })
      .from(storeOrders)
      .innerJoin(checkouts, eq(storeOrders.checkoutId, checkouts.id))
      .where(
        and(
          eq(storeOrders.organizationId, organizationId),
          eq(checkouts.status, query.status),
          anchor
            ? sql`(${storeOrders.createdAt}, ${storeOrders.id}) < (${anchor}, ${query.cursor}::uuid)`
            : undefined,
        ),
      )
      .orderBy(desc(storeOrders.createdAt), desc(storeOrders.id))
      .limit(query.limit + 1);

    const pageRows = rows.slice(0, query.limit);
    const itemsByStoreOrder = await this.loadItemsByStoreOrder(
      this.db,
      pageRows.map((entry) => entry.storeOrder.id),
    );

    const items = pageRows.map((entry) =>
      this.mapMerchantOrderEntry(
        entry.storeOrder,
        entry,
        itemsByStoreOrder.get(entry.storeOrder.id) ?? [],
      ),
    );

    return {
      items,
      nextCursor: rows.length > query.limit ? items.at(-1)!.id : null,
    };
  }

  async readMerchantOrder(organizationId: string, orderId: string) {
    const [entry] = await this.db
      .select({
        storeOrder: storeOrders,
        status: checkouts.status,
        reservationExpiresAt: checkouts.reservationExpiresAt,
        confirmedAt: checkouts.confirmedAt,
        cancelledAt: checkouts.cancelledAt,
        expiredAt: checkouts.expiredAt,
      })
      .from(storeOrders)
      .innerJoin(checkouts, eq(storeOrders.checkoutId, checkouts.id))
      .where(
        and(
          eq(storeOrders.id, orderId),
          eq(storeOrders.organizationId, organizationId),
        ),
      );
    if (!entry) throw new OrdersException('ORDER_NOT_FOUND');

    const itemsByStoreOrder = await this.loadItemsByStoreOrder(this.db, [
      entry.storeOrder.id,
    ]);

    return {
      id: entry.storeOrder.id,
      checkoutId: entry.storeOrder.checkoutId,
      organizationId: entry.storeOrder.organizationId,
      storeId: entry.storeOrder.storeId,
      storeNameSnapshot: entry.storeOrder.storeNameSnapshot,
      storeSlugSnapshot: entry.storeOrder.storeSlugSnapshot,
      status: entry.status,
      subtotalMinor: entry.storeOrder.subtotalMinor,
      currency: 'USD' as const,
      reservationExpiresAt: entry.reservationExpiresAt.toISOString(),
      confirmedAt: entry.confirmedAt?.toISOString() ?? null,
      cancelledAt: entry.cancelledAt?.toISOString() ?? null,
      expiredAt: entry.expiredAt?.toISOString() ?? null,
      createdAt: entry.storeOrder.createdAt.toISOString(),
      items: itemsByStoreOrder.get(entry.storeOrder.id) ?? [],
    };
  }

  private async listCheckouts(query: OrderQuery, customerUserId?: string) {
    const customerScope =
      customerUserId === undefined
        ? undefined
        : eq(checkouts.customerUserId, customerUserId);
    const anchor = query.cursor
      ? this.db
          .select({ createdAt: checkouts.createdAt })
          .from(checkouts)
          .where(and(eq(checkouts.id, query.cursor), customerScope))
      : undefined;

    const rows = await this.db
      .select()
      .from(checkouts)
      .where(
        and(
          customerScope,
          query.status ? eq(checkouts.status, query.status) : undefined,
          anchor
            ? sql`(${checkouts.createdAt}, ${checkouts.id}) < (${anchor}, ${query.cursor}::uuid)`
            : undefined,
        ),
      )
      .orderBy(desc(checkouts.createdAt), desc(checkouts.id))
      .limit(query.limit + 1);

    const pageRows = rows.slice(0, query.limit);
    const items = await this.hydrateCheckouts(this.db, pageRows);
    return {
      items,
      nextCursor: rows.length > query.limit ? items.at(-1)!.id : null,
    };
  }

  private async loadItemsByStoreOrder(
    executor: DatabaseExecutor,
    storeOrderIds: readonly string[],
  ): Promise<Map<string, OrderItemSnapshot[]>> {
    const byStoreOrder = new Map<string, OrderItemSnapshot[]>();
    if (!storeOrderIds.length) return byStoreOrder;

    const itemRows = await executor
      .select()
      .from(orderItems)
      .where(inArray(orderItems.storeOrderId, [...storeOrderIds]))
      .orderBy(asc(orderItems.productId), asc(orderItems.id));

    for (const row of itemRows) {
      const list = byStoreOrder.get(row.storeOrderId) ?? [];
      list.push(mapOrderItem(row));
      byStoreOrder.set(row.storeOrderId, list);
    }
    return byStoreOrder;
  }

  private async hydrateCheckouts(
    executor: DatabaseExecutor,
    checkoutRows: readonly CheckoutRow[],
  ): Promise<CheckoutDetail[]> {
    if (!checkoutRows.length) return [];

    const checkoutIds = checkoutRows.map((row) => row.id);
    const storeOrderRows = await executor
      .select()
      .from(storeOrders)
      .where(inArray(storeOrders.checkoutId, checkoutIds))
      .orderBy(asc(storeOrders.storeId), asc(storeOrders.id));

    const itemRows = storeOrderRows.length
      ? await executor
          .select()
          .from(orderItems)
          .where(inArray(orderItems.checkoutId, checkoutIds))
          .orderBy(asc(orderItems.productId), asc(orderItems.id))
      : [];

    const storesByCheckout = new Map<string, StoreOrderRow[]>();
    for (const row of storeOrderRows) {
      const list = storesByCheckout.get(row.checkoutId) ?? [];
      list.push(row);
      storesByCheckout.set(row.checkoutId, list);
    }

    const itemsByCheckout = new Map<string, OrderItemRow[]>();
    for (const row of itemRows) {
      const list = itemsByCheckout.get(row.checkoutId) ?? [];
      list.push(row);
      itemsByCheckout.set(row.checkoutId, list);
    }

    return checkoutRows.map((checkoutRow) =>
      this.assembleCheckoutDetail(
        checkoutRow,
        storesByCheckout.get(checkoutRow.id) ?? [],
        itemsByCheckout.get(checkoutRow.id) ?? [],
      ),
    );
  }

  private assembleCheckoutDetail(
    checkoutRow: CheckoutRow,
    storeOrderRows: readonly StoreOrderRow[],
    itemRows: readonly OrderItemRow[],
  ): CheckoutDetail {
    const itemsByStoreOrder = new Map<string, OrderItemSnapshot[]>();
    for (const itemRow of itemRows) {
      const list = itemsByStoreOrder.get(itemRow.storeOrderId) ?? [];
      list.push(mapOrderItem(itemRow));
      itemsByStoreOrder.set(itemRow.storeOrderId, list);
    }

    const mappedStores: StoreOrderDetail[] = storeOrderRows
      .slice()
      .sort((a, b) => a.storeId.localeCompare(b.storeId))
      .map((storeRow) => ({
        id: storeRow.id,
        checkoutId: storeRow.checkoutId,
        organizationId: storeRow.organizationId,
        storeId: storeRow.storeId,
        storeNameSnapshot: storeRow.storeNameSnapshot,
        storeSlugSnapshot: storeRow.storeSlugSnapshot,
        subtotalMinor: storeRow.subtotalMinor,
        currency: 'USD',
        createdAt: storeRow.createdAt.toISOString(),
        items: (itemsByStoreOrder.get(storeRow.id) ?? [])
          .slice()
          .sort((a, b) => a.productId.localeCompare(b.productId)),
      }));

    return {
      id: checkoutRow.id,
      customerUserId: checkoutRow.customerUserId,
      sourceCartId: checkoutRow.sourceCartId,
      sourceCartRevision: checkoutRow.sourceCartRevision,
      idempotencyKey: checkoutRow.idempotencyKey,
      requestFingerprint: checkoutRow.requestFingerprint,
      status: checkoutRow.status,
      totalAmountMinor: checkoutRow.totalAmountMinor,
      currency: 'USD',
      reservationExpiresAt: checkoutRow.reservationExpiresAt.toISOString(),
      confirmedAt: checkoutRow.confirmedAt?.toISOString() ?? null,
      cancelledAt: checkoutRow.cancelledAt?.toISOString() ?? null,
      expiredAt: checkoutRow.expiredAt?.toISOString() ?? null,
      createdAt: checkoutRow.createdAt.toISOString(),
      updatedAt: checkoutRow.updatedAt.toISOString(),
      storeOrders: mappedStores,
    };
  }

  /**
   * Pending checkouts past their reservation deadline (PostgreSQL time),
   * served by checkout_pending_expiration_idx. The count is capped at
   * `cap + 1`; lateness comes from an index-ordered lookup of the oldest.
   */
  async observeExpirationBacklog(
    executor: DatabaseExecutor,
    cap: number,
  ): Promise<{ overdue: number; oldestOverdueAgeSeconds: number | null }> {
    const result = await executor.execute<{
      overdue: string;
      oldest_age_s: string | null;
    }>(sql`
      with t as (select clock_timestamp() as now)
      select
        (select count(*) from (select 1 from checkouts, t where status = 'pending_payment' and reservation_expires_at <= t.now limit ${cap + 1}) x)::text as overdue,
        (select extract(epoch from t.now - c.reservation_expires_at) from checkouts c, t where c.status = 'pending_payment' and c.reservation_expires_at <= t.now order by c.reservation_expires_at asc limit 1)::text as oldest_age_s
    `);
    const row = result.rows[0];
    const oldest = row?.oldest_age_s;
    return {
      overdue: Number(row?.overdue ?? 0),
      oldestOverdueAgeSeconds:
        oldest === null || oldest === undefined
          ? null
          : Math.max(0, Number(oldest)),
    };
  }
}
