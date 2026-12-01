import { z } from 'zod';

export const MAX_UNIT_PRICE_MINOR = 2147483647;
export const MAX_ITEM_QUANTITY = 99;
export const MAX_DISTINCT_CART_ITEMS = 100;
export const MAX_LINE_TOTAL_MINOR = MAX_UNIT_PRICE_MINOR * MAX_ITEM_QUANTITY;
export const MAX_ORDER_AMOUNT_MINOR =
  MAX_UNIT_PRICE_MINOR * MAX_ITEM_QUANTITY * MAX_DISTINCT_CART_ITEMS;

export const checkoutStatusSchema = z.enum([
  'pending_payment',
  'confirmed',
  'cancelled',
  'expired',
]);

const moneyMinorSchema = z.number().int().min(1).max(MAX_ORDER_AMOUNT_MINOR);

export const orderListQuerySchema = z.strictObject({
  cursor: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  status: checkoutStatusSchema.optional(),
});

export const orderItemSchema = z.object({
  id: z.uuid(),
  productId: z.uuid(),
  productNameSnapshot: z.string(),
  skuSnapshot: z.string(),
  unitPriceMinor: z.number().int().min(1).max(MAX_UNIT_PRICE_MINOR),
  quantity: z.number().int().min(1).max(MAX_ITEM_QUANTITY),
  lineTotalMinor: z.number().int().min(1).max(MAX_LINE_TOTAL_MINOR),
  createdAt: z.iso.datetime(),
});

export const customerStoreOrderSchema = z.object({
  id: z.uuid(),
  storeId: z.uuid(),
  storeNameSnapshot: z.string(),
  storeSlugSnapshot: z.string(),
  subtotalMinor: moneyMinorSchema,
  currency: z.literal('USD'),
  createdAt: z.iso.datetime(),
  items: z.array(orderItemSchema),
});

export const customerCheckoutSchema = z.object({
  id: z.uuid(),
  status: checkoutStatusSchema,
  totalAmountMinor: moneyMinorSchema,
  currency: z.literal('USD'),
  reservationExpiresAt: z.iso.datetime(),
  confirmedAt: z.iso.datetime().nullable(),
  cancelledAt: z.iso.datetime().nullable(),
  expiredAt: z.iso.datetime().nullable(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  storeOrders: z.array(customerStoreOrderSchema),
});

export const customerCheckoutPageSchema = z.object({
  items: z.array(customerCheckoutSchema),
  nextCursor: z.uuid().nullable(),
});

export const merchantStoreOrderSchema = z.object({
  id: z.uuid(),
  checkoutId: z.uuid(),
  organizationId: z.string(),
  storeId: z.uuid(),
  storeNameSnapshot: z.string(),
  storeSlugSnapshot: z.string(),
  status: checkoutStatusSchema,
  subtotalMinor: moneyMinorSchema,
  currency: z.literal('USD'),
  reservationExpiresAt: z.iso.datetime(),
  confirmedAt: z.iso.datetime().nullable(),
  cancelledAt: z.iso.datetime().nullable(),
  expiredAt: z.iso.datetime().nullable(),
  createdAt: z.iso.datetime(),
  items: z.array(orderItemSchema),
});

export const merchantStoreOrderPageSchema = z.object({
  items: z.array(merchantStoreOrderSchema),
  nextCursor: z.uuid().nullable(),
});

export const adminStoreOrderSchema = customerStoreOrderSchema.extend({
  organizationId: z.string(),
});

export const adminCheckoutSchema = customerCheckoutSchema.extend({
  customerUserId: z.string(),
  sourceCartId: z.uuid(),
  sourceCartRevision: z.number().int().min(1),
  storeOrders: z.array(adminStoreOrderSchema),
});

export const adminCheckoutPageSchema = z.object({
  items: z.array(adminCheckoutSchema),
  nextCursor: z.uuid().nullable(),
});
