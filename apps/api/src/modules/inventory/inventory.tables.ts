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
} from 'drizzle-orm/pg-core';
import { products } from '../catalog/catalog.tables.js';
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
