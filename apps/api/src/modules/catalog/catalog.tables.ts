import { sql } from 'drizzle-orm';
import {
  pgTable,
  uuid,
  text,
  integer,
  timestamp,
  unique,
  check,
  foreignKey,
  index,
  primaryKey,
} from 'drizzle-orm/pg-core';
import { stores } from '../stores/stores.tables.js';

export const categories = pgTable(
  'categories',
  {
    id: uuid().primaryKey(),
    name: text().notNull().unique(),
    status: text({ enum: ['active', 'archived'] })
      .notNull()
      .default('active'),
  },
  (t) => [check('category_status', sql`${t.status} in ('active','archived')`)],
);
export const products = pgTable(
  'products',
  {
    id: uuid().primaryKey(),
    organizationId: text('organization_id').notNull(),
    storeId: uuid('store_id').notNull(),
    categoryId: uuid('category_id')
      .notNull()
      .references(() => categories.id, { onDelete: 'restrict' }),
    sku: text().notNull(),
    name: text().notNull(),
    slug: text().notNull(),
    description: text().notNull(),
    priceMinor: integer('price_minor').notNull(),
    currency: text().notNull().default('USD'),
    status: text({ enum: ['draft', 'active', 'archived'] })
      .notNull()
      .default('draft'),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    foreignKey({
      name: 'product_store_organization_fk',
      columns: [t.storeId, t.organizationId],
      foreignColumns: [stores.id, stores.organizationId],
    }).onDelete('restrict'),
    unique('product_tenant_key').on(t.id, t.organizationId, t.storeId),
    unique('product_store_sku').on(t.storeId, t.sku),
    unique('product_store_slug').on(t.storeId, t.slug),
    check('product_price_positive', sql`${t.priceMinor}>0`),
    check('product_usd', sql`${t.currency}='USD'`),
    check('product_status', sql`${t.status} in ('draft','active','archived')`),
    index('product_store_page').on(t.storeId, t.id),
    index('product_category_page').on(t.categoryId, t.id),
    index('product_search').using(
      'gin',
      sql`to_tsvector('simple', ${t.name} || ' ' || ${t.description})`,
    ),
  ],
);
export const productImages = pgTable(
  'product_images',
  {
    productId: uuid('product_id')
      .notNull()
      .references(() => products.id, { onDelete: 'restrict' }),
    position: integer().notNull(),
    url: text().notNull(),
    alt: text(),
  },
  (t) => [
    primaryKey({ columns: [t.productId, t.position] }),
    check('product_image_position', sql`${t.position} between 0 and 7`),
  ],
);
