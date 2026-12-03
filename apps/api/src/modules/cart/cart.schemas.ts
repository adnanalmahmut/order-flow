import { z } from 'zod';
export const quantitySchema = z
  .strictObject({
    quantity: z.number().int().min(1).max(99),
  })
  .meta({ id: 'SetCartItemQuantityRequestDto' });
export const emptyCartBody = z.strictObject({}).optional();
const money = z.number().int().nonnegative();
export const cartLineSchema = z
  .object({
    id: z.uuid(),
    productId: z.uuid(),
    sku: z.string(),
    name: z.string(),
    quantity: z.number().int(),
    unitPriceMinor: money,
    lineTotalMinor: money,
    availability: z.enum([
      'available',
      'insufficient_stock',
      'store_unavailable',
      'product_unavailable',
    ]),
  })
  .meta({ id: 'CartLineDto' });
export const cartGroupSchema = z
  .object({
    storeId: z.uuid(),
    storeName: z.string(),
    storeSlug: z.string(),
    items: z.array(cartLineSchema),
    subtotalMinor: money,
  })
  .meta({ id: 'CartStoreGroupDto' });
export const cartResponseSchema = z
  .object({
    id: z.uuid(),
    currency: z.literal('USD'),
    stores: z.array(cartGroupSchema),
    cartTotalMinor: money,
  })
  .meta({ id: 'CartDto' });
