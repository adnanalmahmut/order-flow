import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { quantitySchema } from './cart.schemas.js';
import { cartView } from './cart.service.js';
it('computes the maximum supported cart total exactly in USD minor units', () => {
  const lines = Array.from({ length: 100 }, (_, i) => ({
    id: randomUUID(),
    productId: randomUUID(),
    slot: i + 1,
    quantity: 99,
  }));
  const products = new Map(
    lines.map((l) => [
      l.productId,
      {
        id: l.productId,
        name: 'Product',
        sku: l.productId,
        storeId: 'store',
        storeName: 'Store',
        storeSlug: 'store',
        saleStatus: 'available' as const,
        priceMinor: 2147483647,
      },
    ]),
  );
  const stock = new Map(lines.map((l) => [l.productId, 99]));
  const view = cartView(randomUUID(), lines, { products, stock });
  expect(BigInt(view.cartTotalMinor)).toBe(2147483647n * 99n * 100n);
  expect(view.stores[0]!.subtotalMinor).toBe(view.cartTotalMinor);
});
it('accepts only absolute quantities from one through 99', () => {
  for (const body of [
    { quantity: 0 },
    { quantity: 100 },
    { quantity: 1.5 },
    { quantity: 1, priceMinor: 50 },
    { quantity: 1, userId: 'someone' },
  ])
    expect(quantitySchema.safeParse(body).success).toBe(false);
  expect(quantitySchema.parse({ quantity: 99 })).toEqual({ quantity: 99 });
});
