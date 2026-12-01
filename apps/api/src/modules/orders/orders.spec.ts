import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { validatePendingCheckoutAmounts } from './orders.repository.js';
import {
  MAX_ITEM_QUANTITY,
  MAX_ORDER_AMOUNT_MINOR,
  MAX_UNIT_PRICE_MINOR,
  customerCheckoutSchema,
  merchantStoreOrderSchema,
  orderListQuerySchema,
} from './orders.schemas.js';

describe('Orders domain money & contract invariants', () => {
  it('computes and validates the maximum supported checkout total (21,260,088,105,300 cents)', () => {
    const storeOrders = [
      {
        organizationId: 'org-1',
        storeId: randomUUID(),
        storeNameSnapshot: 'Store One',
        storeSlugSnapshot: 'store-one',
        subtotalMinor: MAX_UNIT_PRICE_MINOR * MAX_ITEM_QUANTITY * 50,
        items: Array.from({ length: 50 }, () => ({
          productId: randomUUID(),
          productNameSnapshot: 'Item',
          skuSnapshot: 'SKU',
          unitPriceMinor: MAX_UNIT_PRICE_MINOR,
          quantity: MAX_ITEM_QUANTITY,
          lineTotalMinor: MAX_UNIT_PRICE_MINOR * MAX_ITEM_QUANTITY,
        })),
      },
      {
        organizationId: 'org-2',
        storeId: randomUUID(),
        storeNameSnapshot: 'Store Two',
        storeSlugSnapshot: 'store-two',
        subtotalMinor: MAX_UNIT_PRICE_MINOR * MAX_ITEM_QUANTITY * 50,
        items: Array.from({ length: 50 }, () => ({
          productId: randomUUID(),
          productNameSnapshot: 'Item',
          skuSnapshot: 'SKU',
          unitPriceMinor: MAX_UNIT_PRICE_MINOR,
          quantity: MAX_ITEM_QUANTITY,
          lineTotalMinor: MAX_UNIT_PRICE_MINOR * MAX_ITEM_QUANTITY,
        })),
      },
    ];

    expect(MAX_ORDER_AMOUNT_MINOR).toBe(21260088105300);
    expect(Number.isSafeInteger(MAX_ORDER_AMOUNT_MINOR)).toBe(true);

    const validated = validatePendingCheckoutAmounts({
      customerUserId: 'cust-1',
      sourceCartId: randomUUID(),
      sourceCartRevision: 1,
      idempotencyKey: randomUUID(),
      requestFingerprint: 'fp-1',
      totalAmountMinor: MAX_ORDER_AMOUNT_MINOR,
      currency: 'USD',
      reservationExpiresAt: new Date(Date.now() + 900_000),
      storeOrders,
    });

    expect(validated.totalAmountMinor).toBe(21260088105300);
    const serialized = JSON.parse(
      JSON.stringify({ totalAmountMinor: validated.totalAmountMinor }),
    ) as { totalAmountMinor: number };
    expect(serialized.totalAmountMinor).toBe(21260088105300);
  });

  it('rejects mismatched line totals, store subtotals, and checkout totals', () => {
    const storeId = randomUUID();
    const productId = randomUUID();
    const base = {
      customerUserId: 'cust-1',
      sourceCartId: randomUUID(),
      sourceCartRevision: 1,
      idempotencyKey: randomUUID(),
      requestFingerprint: 'fp-1',
      currency: 'USD' as const,
      reservationExpiresAt: new Date(Date.now() + 900_000),
    };

    expect(() =>
      validatePendingCheckoutAmounts({
        ...base,
        totalAmountMinor: 201,
        storeOrders: [
          {
            organizationId: 'org-1',
            storeId,
            storeNameSnapshot: 'Store',
            storeSlugSnapshot: 'store',
            subtotalMinor: 201,
            items: [
              {
                productId,
                productNameSnapshot: 'Apple',
                skuSnapshot: 'APL-1',
                unitPriceMinor: 100,
                quantity: 2,
                lineTotalMinor: 201,
              },
            ],
          },
        ],
      }),
    ).toThrow(RangeError);

    expect(() =>
      validatePendingCheckoutAmounts({
        ...base,
        totalAmountMinor: 201,
        storeOrders: [
          {
            organizationId: 'org-1',
            storeId,
            storeNameSnapshot: 'Store',
            storeSlugSnapshot: 'store',
            subtotalMinor: 201,
            items: [
              {
                productId,
                productNameSnapshot: 'Apple',
                skuSnapshot: 'APL-1',
                unitPriceMinor: 100,
                quantity: 2,
                lineTotalMinor: 200,
              },
            ],
          },
        ],
      }),
    ).toThrow(RangeError);

    expect(() =>
      validatePendingCheckoutAmounts({
        ...base,
        totalAmountMinor: 201,
        storeOrders: [
          {
            organizationId: 'org-1',
            storeId,
            storeNameSnapshot: 'Store',
            storeSlugSnapshot: 'store',
            subtotalMinor: 200,
            items: [
              {
                productId,
                productNameSnapshot: 'Apple',
                skuSnapshot: 'APL-1',
                unitPriceMinor: 100,
                quantity: 2,
                lineTotalMinor: 200,
              },
            ],
          },
        ],
      }),
    ).toThrow(RangeError);
  });

  it('rejects overflow amounts above MAX_ORDER_AMOUNT_MINOR', () => {
    expect(() =>
      validatePendingCheckoutAmounts({
        customerUserId: 'cust-1',
        sourceCartId: randomUUID(),
        sourceCartRevision: 1,
        idempotencyKey: randomUUID(),
        requestFingerprint: 'fp-1',
        totalAmountMinor: MAX_ORDER_AMOUNT_MINOR + 1,
        currency: 'USD',
        reservationExpiresAt: new Date(Date.now() + 900_000),
        storeOrders: [
          {
            organizationId: 'org-1',
            storeId: randomUUID(),
            storeNameSnapshot: 'Store',
            storeSlugSnapshot: 'store',
            subtotalMinor: MAX_ORDER_AMOUNT_MINOR + 1,
            items: Array.from({ length: 101 }, () => ({
              productId: randomUUID(),
              productNameSnapshot: 'Item',
              skuSnapshot: 'SKU',
              unitPriceMinor: MAX_UNIT_PRICE_MINOR,
              quantity: MAX_ITEM_QUANTITY,
              lineTotalMinor: MAX_UNIT_PRICE_MINOR * MAX_ITEM_QUANTITY,
            })),
          },
        ],
      }),
    ).toThrow(RangeError);
  });

  it('validates list query bounds and strips sensitive fields from customer and merchant schemas', () => {
    expect(orderListQuerySchema.parse({})).toEqual({ limit: 20 });
    expect(orderListQuerySchema.safeParse({ limit: 101 }).success).toBe(false);
    expect(orderListQuerySchema.safeParse({ status: 'unknown' }).success).toBe(
      false,
    );

    const now = new Date().toISOString();
    const customerParsed = customerCheckoutSchema.parse({
      id: randomUUID(),
      status: 'pending_payment',
      totalAmountMinor: 500,
      currency: 'USD',
      reservationExpiresAt: now,
      confirmedAt: null,
      cancelledAt: null,
      expiredAt: null,
      createdAt: now,
      updatedAt: now,
      idempotencyKey: randomUUID(),
      requestFingerprint: 'secret-fp',
      storeOrders: [],
    });
    expect(customerParsed).not.toHaveProperty('idempotencyKey');
    expect(customerParsed).not.toHaveProperty('requestFingerprint');

    const merchantParsed = merchantStoreOrderSchema.parse({
      id: randomUUID(),
      checkoutId: randomUUID(),
      organizationId: 'org-1',
      storeId: randomUUID(),
      storeNameSnapshot: 'Store',
      storeSlugSnapshot: 'store',
      status: 'pending_payment',
      subtotalMinor: 500,
      currency: 'USD',
      reservationExpiresAt: now,
      confirmedAt: null,
      cancelledAt: null,
      expiredAt: null,
      createdAt: now,
      customerUserId: 'secret-customer',
      totalAmountMinor: 9999,
      idempotencyKey: randomUUID(),
      items: [],
    });
    expect(merchantParsed).not.toHaveProperty('customerUserId');
    expect(merchantParsed).not.toHaveProperty('totalAmountMinor');
    expect(merchantParsed).not.toHaveProperty('idempotencyKey');
  });
});
