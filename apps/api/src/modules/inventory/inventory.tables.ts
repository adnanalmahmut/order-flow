import { sql } from 'drizzle-orm';
import {
  pgTable,
  uuid,
  text,
  integer,
  timestamp,
  unique,
  foreignKey,
  check,
  index,
} from 'drizzle-orm/pg-core';
import { products } from '../catalog/catalog.tables.js';
import { checkouts, orderItems } from '../orders/orders.tables.js';
import { user } from '../../infrastructure/database/schema/auth.schema.js';

export const inventoryItems = pgTable(
  'inventory_items',
  {
    productId: uuid('product_id').primaryKey(),
    organizationId: text('organization_id').notNull(),
    storeId: uuid('store_id').notNull(),
    onHand: integer('on_hand').notNull().default(0),
    reserved: integer().notNull().default(0),
    version: integer().notNull().default(0),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    foreignKey({
      name: 'inventory_product_tenant_fk',
      columns: [t.productId, t.organizationId, t.storeId],
      foreignColumns: [products.id, products.organizationId, products.storeId],
    }).onDelete('restrict'),
    unique('inventory_tenant_key').on(t.productId, t.organizationId, t.storeId),
    check(
      'inventory_quantity_bounds',
      sql`${t.onHand}>=0 and ${t.reserved}>=0 and ${t.reserved}<=${t.onHand} and ${t.version}>=0`,
    ),
  ],
);
export const inventoryMovements = pgTable(
  'inventory_movements',
  {
    id: uuid().primaryKey(),
    productId: uuid('product_id').notNull(),
    organizationId: text('organization_id').notNull(),
    storeId: uuid('store_id').notNull(),
    operationId: uuid('operation_id').notNull(),
    type: text({ enum: ['increase', 'decrease'] }).notNull(),
    quantityChange: integer('quantity_change').notNull(),
    beforeQuantity: integer('before_quantity').notNull(),
    afterQuantity: integer('after_quantity').notNull(),
    version: integer().notNull(),
    actorUserId: text('actor_user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'restrict' }),
    reason: text(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    foreignKey({
      name: 'movement_inventory_tenant_fk',
      columns: [t.productId, t.organizationId, t.storeId],
      foreignColumns: [
        inventoryItems.productId,
        inventoryItems.organizationId,
        inventoryItems.storeId,
      ],
    }).onDelete('restrict'),
    unique('inventory_operation').on(t.organizationId, t.operationId),
    unique('inventory_product_version').on(t.productId, t.version),
    check(
      'movement_quantities',
      sql`${t.version}>0 and ${t.beforeQuantity}>=0 and ${t.afterQuantity}>=0 and ${t.afterQuantity}::bigint-${t.beforeQuantity}=${t.quantityChange} and ((${t.type}='increase' and ${t.quantityChange}>0) or (${t.type}='decrease' and ${t.quantityChange}<0))`,
    ),
  ],
);

export const inventoryReservations = pgTable(
  'inventory_reservations',
  {
    id: uuid().primaryKey(),
    orderItemId: uuid('order_item_id').notNull().unique(),
    checkoutId: uuid('checkout_id')
      .notNull()
      .references(() => checkouts.id, { onDelete: 'restrict' }),
    productId: uuid('product_id').notNull(),
    organizationId: text('organization_id').notNull(),
    storeId: uuid('store_id').notNull(),
    reservedQuantity: integer('reserved_quantity').notNull(),
    status: text({ enum: ['held', 'released', 'consumed'] })
      .notNull()
      .default('held'),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    releasedAt: timestamp('released_at', { withTimezone: true }),
    consumedAt: timestamp('consumed_at', { withTimezone: true }),
  },
  (t) => [
    unique('inventory_reservation_tenant_key').on(
      t.id,
      t.productId,
      t.organizationId,
      t.storeId,
    ),
    unique('inventory_reservation_ledger_key').on(
      t.id,
      t.checkoutId,
      t.productId,
      t.organizationId,
      t.storeId,
      t.reservedQuantity,
    ),
    foreignKey({
      name: 'reservation_order_item_fk',
      columns: [
        t.orderItemId,
        t.checkoutId,
        t.productId,
        t.organizationId,
        t.storeId,
        t.reservedQuantity,
      ],
      foreignColumns: [
        orderItems.id,
        orderItems.checkoutId,
        orderItems.productId,
        orderItems.organizationId,
        orderItems.storeId,
        orderItems.quantity,
      ],
    })
      .onDelete('restrict')
      .onUpdate('restrict'),
    foreignKey({
      name: 'reservation_inventory_tenant_fk',
      columns: [t.productId, t.organizationId, t.storeId],
      foreignColumns: [
        inventoryItems.productId,
        inventoryItems.organizationId,
        inventoryItems.storeId,
      ],
    })
      .onDelete('restrict')
      .onUpdate('restrict'),
    check(
      'reservation_quantity_bounds',
      sql`${t.reservedQuantity} between 1 and 99`,
    ),
    check(
      'reservation_status',
      sql`${t.status} in ('held', 'released', 'consumed')`,
    ),
    check(
      'reservation_lifecycle_timestamps',
      sql`
      (${t.status} = 'held' and ${t.releasedAt} is null and ${t.consumedAt} is null)
      or (${t.status} = 'released' and ${t.releasedAt} is not null and ${t.consumedAt} is null)
      or (${t.status} = 'consumed' and ${t.consumedAt} is not null and ${t.releasedAt} is null)`,
    ),
    index('reservation_checkout_product_idx').on(t.checkoutId, t.productId),
    index('reservation_product_held_idx')
      .on(t.productId)
      .where(sql`${t.status} = 'held'`),
  ],
);

export const inventoryReservationEvents = pgTable(
  'inventory_reservation_events',
  {
    id: uuid().primaryKey(),
    reservationId: uuid('reservation_id').notNull(),
    checkoutId: uuid('checkout_id')
      .notNull()
      .references(() => checkouts.id, { onDelete: 'restrict' }),
    productId: uuid('product_id').notNull(),
    organizationId: text('organization_id').notNull(),
    storeId: uuid('store_id').notNull(),
    eventType: text('event_type', {
      enum: ['reserved', 'released', 'consumed'],
    }).notNull(),
    quantity: integer().notNull(),
    beforeOnHand: integer('before_on_hand').notNull(),
    afterOnHand: integer('after_on_hand').notNull(),
    beforeReserved: integer('before_reserved').notNull(),
    afterReserved: integer('after_reserved').notNull(),
    inventoryVersion: integer('inventory_version').notNull(),
    actorUserId: text('actor_user_id').references(() => user.id, {
      onDelete: 'restrict',
    }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    foreignKey({
      name: 'reservation_event_reservation_ledger_fk',
      columns: [
        t.reservationId,
        t.checkoutId,
        t.productId,
        t.organizationId,
        t.storeId,
        t.quantity,
      ],
      foreignColumns: [
        inventoryReservations.id,
        inventoryReservations.checkoutId,
        inventoryReservations.productId,
        inventoryReservations.organizationId,
        inventoryReservations.storeId,
        inventoryReservations.reservedQuantity,
      ],
    })
      .onDelete('restrict')
      .onUpdate('restrict'),
    foreignKey({
      name: 'reservation_event_inventory_fk',
      columns: [t.productId, t.organizationId, t.storeId],
      foreignColumns: [
        inventoryItems.productId,
        inventoryItems.organizationId,
        inventoryItems.storeId,
      ],
    })
      .onDelete('restrict')
      .onUpdate('restrict'),
    unique('reservation_event_product_version').on(
      t.productId,
      t.inventoryVersion,
    ),
    unique('reservation_event_reservation_type').on(
      t.reservationId,
      t.eventType,
    ),
    check(
      'reservation_event_invariants',
      sql`
      ${t.inventoryVersion} > 0
      and ${t.quantity} between 1 and 99
      and ${t.beforeOnHand} >= 0 and ${t.afterOnHand} >= 0
      and ${t.beforeReserved} >= 0 and ${t.afterReserved} >= 0
      and ${t.beforeReserved} <= ${t.beforeOnHand}
      and ${t.afterReserved} <= ${t.afterOnHand}
      and (
        (${t.eventType} = 'reserved' and ${t.afterOnHand} = ${t.beforeOnHand} and ${t.afterReserved}::bigint - ${t.beforeReserved}::bigint = ${t.quantity})
        or (${t.eventType} = 'released' and ${t.afterOnHand} = ${t.beforeOnHand} and ${t.beforeReserved}::bigint - ${t.afterReserved}::bigint = ${t.quantity})
        or (${t.eventType} = 'consumed' and ${t.beforeOnHand}::bigint - ${t.afterOnHand}::bigint = ${t.quantity} and ${t.beforeReserved}::bigint - ${t.afterReserved}::bigint = ${t.quantity})
      )`,
    ),
    index('reservation_event_checkout_idx').on(t.checkoutId, t.createdAt),
  ],
);
