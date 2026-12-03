import { z } from 'zod';

const MAX_UNIT_PRICE_MINOR = 2147483647;
const MAX_ITEM_QUANTITY = 99;
const MAX_LINE_TOTAL_MINOR = MAX_UNIT_PRICE_MINOR * MAX_ITEM_QUANTITY;
const MAX_ORDER_AMOUNT_MINOR = MAX_LINE_TOTAL_MINOR * 100;

export const idempotencyKeyHeaderSchema = z
  .uuid()
  .transform((value) => value.toLowerCase());

export const createCheckoutBodySchema = z
  .strictObject({
    quoteToken: z.string().regex(/^qt_v1_[a-f0-9]{64}$/),
  })
  .meta({ id: 'CreateCheckoutRequestDto' });

export const emptyCheckoutActionBodySchema = z.strictObject({}).optional();

export const quoteAvailabilitySchema = z.enum([
  'available',
  'insufficient_stock',
  'store_unavailable',
  'product_unavailable',
]);

export const quoteReasonSchema = z.enum([
  'empty_cart',
  'product_unavailable',
  'store_unavailable',
  'insufficient_stock',
]);

export const quoteItemSchema = z
  .object({
    productId: z.uuid(),
    sku: z.string(),
    name: z.string(),
    quantity: z.number().int().min(1).max(MAX_ITEM_QUANTITY),
    unitPriceMinor: z.number().int().min(1).max(MAX_UNIT_PRICE_MINOR),
    lineTotalMinor: z.number().int().min(0).max(MAX_LINE_TOTAL_MINOR),
    availability: quoteAvailabilitySchema,
  })
  .meta({ id: 'CheckoutQuoteItemDto' });

export const quoteStoreGroupSchema = z
  .object({
    storeId: z.uuid(),
    storeName: z.string(),
    storeSlug: z.string(),
    subtotalMinor: z.number().int().min(0).max(MAX_ORDER_AMOUNT_MINOR),
    items: z.array(quoteItemSchema),
  })
  .meta({ id: 'CheckoutQuoteStoreGroupDto' });

export const checkoutQuoteResponseSchema = z
  .object({
    eligible: z.boolean(),
    reasons: z.array(quoteReasonSchema),
    currency: z.literal('USD'),
    cartId: z.uuid().nullable(),
    cartRevision: z.number().int().nonnegative(),
    stores: z.array(quoteStoreGroupSchema),
    totalAmountMinor: z.number().int().min(0).max(MAX_ORDER_AMOUNT_MINOR),
    quoteToken: z.string().nullable(),
  })
  .meta({ id: 'CheckoutQuoteDto' });

export const checkoutOrderItemResponseSchema = z
  .object({
    id: z.uuid(),
    productId: z.uuid(),
    productNameSnapshot: z.string(),
    skuSnapshot: z.string(),
    unitPriceMinor: z.number().int().min(1).max(MAX_UNIT_PRICE_MINOR),
    quantity: z.number().int().min(1).max(MAX_ITEM_QUANTITY),
    lineTotalMinor: z.number().int().min(1).max(MAX_LINE_TOTAL_MINOR),
    createdAt: z.iso.datetime(),
  })
  .meta({ id: 'CheckoutResultItemDto' });

export const checkoutStoreOrderResponseSchema = z
  .object({
    id: z.uuid(),
    storeId: z.uuid(),
    storeNameSnapshot: z.string(),
    storeSlugSnapshot: z.string(),
    subtotalMinor: z.number().int().min(1).max(MAX_ORDER_AMOUNT_MINOR),
    currency: z.literal('USD'),
    createdAt: z.iso.datetime(),
    items: z.array(checkoutOrderItemResponseSchema),
  })
  .meta({ id: 'CheckoutResultStoreOrderDto' });

export const checkoutResponseSchema = z
  .object({
    id: z.uuid(),
    status: z.enum(['pending_payment', 'confirmed', 'cancelled', 'expired']),
    totalAmountMinor: z.number().int().min(1).max(MAX_ORDER_AMOUNT_MINOR),
    currency: z.literal('USD'),
    reservationExpiresAt: z.iso.datetime(),
    confirmedAt: z.iso.datetime().nullable(),
    cancelledAt: z.iso.datetime().nullable(),
    expiredAt: z.iso.datetime().nullable(),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
    storeOrders: z.array(checkoutStoreOrderResponseSchema),
  })
  .meta({ id: 'CheckoutResultDto' });
