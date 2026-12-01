import { sql } from 'drizzle-orm';
import {
  bigint,
  check,
  foreignKey,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';
import { user } from '../../infrastructure/database/schema/auth.schema.js';
import { products } from '../catalog/catalog.tables.js';
import { stores } from '../stores/stores.tables.js';

export const checkouts = pgTable(
  'checkouts',
  {
    id: uuid().primaryKey(),
    customerUserId: text('customer_user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'restrict' }),
    sourceCartId: uuid('source_cart_id').notNull(),
    sourceCartRevision: integer('source_cart_revision').notNull(),
    idempotencyKey: uuid('idempotency_key').notNull(),
    requestFingerprint: text('request_fingerprint').notNull(),
    status: text({
      enum: ['pending_payment', 'confirmed', 'cancelled', 'expired'],
    })
      .notNull()
      .default('pending_payment'),
    totalAmountMinor: bigint('total_amount_minor', {
      mode: 'number',
    }).notNull(),
    currency: text().notNull().default('USD'),
    reservationExpiresAt: timestamp('reservation_expires_at', {
      withTimezone: true,
    }).notNull(),
    confirmedAt: timestamp('confirmed_at', { withTimezone: true }),
    cancelledAt: timestamp('cancelled_at', { withTimezone: true }),
    expiredAt: timestamp('expired_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    unique('checkout_customer_idempotency_key').on(
      t.customerUserId,
      t.idempotencyKey,
    ),
    unique('checkout_source_cart_revision_unique').on(
      t.sourceCartId,
      t.sourceCartRevision,
    ),
    // Composite target referenced by payments to enforce matching customer, amount, and currency.
    unique('checkout_payment_key').on(
      t.id,
      t.customerUserId,
      t.totalAmountMinor,
      t.currency,
    ),
    check(
      'checkout_source_cart_revision_positive',
      sql`${t.sourceCartRevision} >= 1`,
    ),
    check(
      'checkout_fingerprint_non_empty',
      sql`length(trim(${t.requestFingerprint})) > 0`,
    ),
    check(
      'checkout_status',
      sql`${t.status} in ('pending_payment', 'confirmed', 'cancelled', 'expired')`,
    ),
    check(
      'checkout_total_bounds',
      sql`${t.totalAmountMinor} between 1 and 21260088105300`,
    ),
    check('checkout_currency_usd', sql`${t.currency} = 'USD'`),
    check(
      'checkout_reservation_deadline_valid',
      sql`${t.reservationExpiresAt} > ${t.createdAt}`,
    ),
    check(
      'checkout_lifecycle_timestamps',
      sql`
      (${t.status} = 'pending_payment' and ${t.confirmedAt} is null and ${t.cancelledAt} is null and ${t.expiredAt} is null)
      or (${t.status} = 'confirmed' and ${t.confirmedAt} is not null and ${t.cancelledAt} is null and ${t.expiredAt} is null)
      or (${t.status} = 'cancelled' and ${t.confirmedAt} is null and ${t.cancelledAt} is not null and ${t.expiredAt} is null)
      or (${t.status} = 'expired' and ${t.confirmedAt} is null and ${t.cancelledAt} is null and ${t.expiredAt} is not null)`,
    ),
    index('checkout_created_page').on(t.createdAt.desc(), t.id.desc()),
    index('checkout_status_page').on(t.status, t.createdAt.desc(), t.id.desc()),
    index('checkout_customer_page').on(
      t.customerUserId,
      t.createdAt.desc(),
      t.id.desc(),
    ),
    index('checkout_customer_status_page').on(
      t.customerUserId,
      t.status,
      t.createdAt.desc(),
      t.id.desc(),
    ),
    index('checkout_pending_expiration_idx')
      .on(t.reservationExpiresAt, t.id)
      .where(sql`${t.status} = 'pending_payment'`),
  ],
);

export const storeOrders = pgTable(
  'store_orders',
  {
    id: uuid().primaryKey(),
    checkoutId: uuid('checkout_id')
      .notNull()
      .references(() => checkouts.id, { onDelete: 'restrict' }),
    organizationId: text('organization_id').notNull(),
    storeId: uuid('store_id').notNull(),
    storeNameSnapshot: text('store_name_snapshot').notNull(),
    storeSlugSnapshot: text('store_slug_snapshot').notNull(),
    subtotalMinor: bigint('subtotal_minor', { mode: 'number' }).notNull(),
    currency: text().notNull().default('USD'),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    unique('store_order_checkout_store_unique').on(t.checkoutId, t.storeId),
    unique('store_order_tenant_key').on(
      t.id,
      t.checkoutId,
      t.organizationId,
      t.storeId,
    ),
    foreignKey({
      name: 'store_order_store_organization_fk',
      columns: [t.storeId, t.organizationId],
      foreignColumns: [stores.id, stores.organizationId],
    })
      .onDelete('restrict')
      .onUpdate('restrict'),
    check(
      'store_order_subtotal_bounds',
      sql`${t.subtotalMinor} between 1 and 21260088105300`,
    ),
    check('store_order_currency_usd', sql`${t.currency} = 'USD'`),
    check(
      'store_order_snapshots_non_empty',
      sql`length(trim(${t.storeNameSnapshot})) > 0 and length(trim(${t.storeSlugSnapshot})) > 0`,
    ),
    index('store_order_organization_page').on(
      t.organizationId,
      t.createdAt.desc(),
      t.id.desc(),
    ),
    index('store_order_checkout_idx').on(t.checkoutId, t.id),
  ],
);

export const orderItems = pgTable(
  'order_items',
  {
    id: uuid().primaryKey(),
    storeOrderId: uuid('store_order_id').notNull(),
    checkoutId: uuid('checkout_id').notNull(),
    organizationId: text('organization_id').notNull(),
    storeId: uuid('store_id').notNull(),
    productId: uuid('product_id').notNull(),
    productNameSnapshot: text('product_name_snapshot').notNull(),
    skuSnapshot: text('sku_snapshot').notNull(),
    unitPriceMinor: integer('unit_price_minor').notNull(),
    quantity: integer().notNull(),
    lineTotalMinor: bigint('line_total_minor', { mode: 'number' }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    unique('order_item_store_order_product_unique').on(
      t.storeOrderId,
      t.productId,
    ),
    // Composite target referenced by inventory_reservations to guarantee matching quantity and tenant identity.
    unique('order_item_reservation_key').on(
      t.id,
      t.checkoutId,
      t.productId,
      t.organizationId,
      t.storeId,
      t.quantity,
    ),
    foreignKey({
      name: 'order_item_store_order_fk',
      columns: [t.storeOrderId, t.checkoutId, t.organizationId, t.storeId],
      foreignColumns: [
        storeOrders.id,
        storeOrders.checkoutId,
        storeOrders.organizationId,
        storeOrders.storeId,
      ],
    })
      .onDelete('restrict')
      .onUpdate('restrict'),
    foreignKey({
      name: 'order_item_product_tenant_fk',
      columns: [t.productId, t.organizationId, t.storeId],
      foreignColumns: [products.id, products.organizationId, products.storeId],
    })
      .onDelete('restrict')
      .onUpdate('restrict'),
    check('order_item_unit_price_positive', sql`${t.unitPriceMinor} > 0`),
    check('order_item_quantity_bounds', sql`${t.quantity} between 1 and 99`),
    check(
      'order_item_line_total_exact',
      sql`${t.lineTotalMinor} = ${t.unitPriceMinor}::bigint * ${t.quantity}::bigint`,
    ),
    check(
      'order_item_snapshots_non_empty',
      sql`length(trim(${t.productNameSnapshot})) > 0 and length(trim(${t.skuSnapshot})) > 0`,
    ),
    index('order_item_checkout_idx').on(t.checkoutId, t.productId),
  ],
);
