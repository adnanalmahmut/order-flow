import { sql } from 'drizzle-orm';
import {
  pgTable,
  uuid,
  text,
  integer,
  timestamp,
  unique,
  check,
} from 'drizzle-orm/pg-core';
import { user } from '../../infrastructure/database/schema/auth.schema.js';
import { products } from '../catalog/catalog.tables.js';
export const carts = pgTable(
  'carts',
  {
    id: uuid().primaryKey(),
    userId: text('user_id')
      .notNull()
      .unique()
      .references(() => user.id, { onDelete: 'cascade' }),
    revision: integer().notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [check('cart_revision_bounds', sql`${t.revision} >= 0`)],
);
export const cartItems = pgTable(
  'cart_items',
  {
    id: uuid().primaryKey(),
    cartId: uuid('cart_id')
      .notNull()
      .references(() => carts.id, { onDelete: 'cascade' }),
    productId: uuid('product_id')
      .notNull()
      .references(() => products.id, { onDelete: 'restrict' }),
    quantity: integer().notNull(),
    slot: integer().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    unique('cart_product').on(t.cartId, t.productId),
    unique('cart_slot').on(t.cartId, t.slot),
    check('cart_slot_bounds', sql`${t.slot} between 1 and 100`),
    check('cart_quantity_bounds', sql`${t.quantity} between 1 and 99`),
  ],
);
