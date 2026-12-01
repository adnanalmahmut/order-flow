import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  computeQuoteToken,
  computeRequestFingerprint,
  tokensMatch,
} from './checkout.fingerprint.js';
import {
  createCheckoutBodySchema,
  idempotencyKeyHeaderSchema,
} from './checkout.schemas.js';

describe('Checkout quote fingerprint & strict request schemas', () => {
  it('produces identical SHA-256 quote tokens regardless of store or item input ordering', () => {
    const customerUserId = 'cust-1';
    const cartId = randomUUID();
    const storeA = {
      storeId: '11111111-1111-4111-8111-111111111111',
      organizationId: 'org-a',
      storeName: 'Alpha',
      storeSlug: 'alpha',
      subtotalMinor: 700,
      items: [
        {
          productId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          sku: 'SKU-1',
          name: 'One',
          quantity: 1,
          unitPriceMinor: 300,
          lineTotalMinor: 300,
        },
        {
          productId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
          sku: 'SKU-2',
          name: 'Two',
          quantity: 2,
          unitPriceMinor: 200,
          lineTotalMinor: 400,
        },
      ],
    };
    const storeB = {
      storeId: '22222222-2222-4222-8222-222222222222',
      organizationId: 'org-b',
      storeName: 'Beta',
      storeSlug: 'beta',
      subtotalMinor: 500,
      items: [
        {
          productId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
          sku: 'SKU-3',
          name: 'Three',
          quantity: 1,
          unitPriceMinor: 500,
          lineTotalMinor: 500,
        },
      ],
    };

    const t1 = computeQuoteToken({
      customerUserId,
      cartId,
      cartRevision: 3,
      currency: 'USD',
      totalAmountMinor: 1200,
      stores: [storeA, storeB],
    });
    const t2 = computeQuoteToken({
      customerUserId,
      cartId: cartId.toUpperCase(),
      cartRevision: 3,
      currency: 'USD',
      totalAmountMinor: 1200,
      stores: [
        storeB,
        {
          ...storeA,
          items: [...storeA.items].reverse(),
        },
      ],
    });

    expect(t1).toMatch(/^qt_v1_[a-f0-9]{64}$/);
    expect(t1).toBe(t2);
    expect(tokensMatch(t1, t2)).toBe(true);
    expect(computeRequestFingerprint(t1)).toHaveLength(64);
  });

  it('changes quote token when customer, revision, or individual item prices change even with identical total', () => {
    const cartId = randomUUID();
    const storeId = randomUUID();
    const p1 = randomUUID();
    const p2 = randomUUID();

    const base = computeQuoteToken({
      customerUserId: 'cust-1',
      cartId,
      cartRevision: 2,
      currency: 'USD',
      totalAmountMinor: 1000,
      stores: [
        {
          storeId,
          organizationId: 'org-1',
          storeName: 'Store',
          storeSlug: 'store',
          subtotalMinor: 1000,
          items: [
            {
              productId: p1,
              sku: 'A',
              name: 'A',
              quantity: 1,
              unitPriceMinor: 400,
              lineTotalMinor: 400,
            },
            {
              productId: p2,
              sku: 'B',
              name: 'B',
              quantity: 1,
              unitPriceMinor: 600,
              lineTotalMinor: 600,
            },
          ],
        },
      ],
    });

    const swappedPricesSameTotal = computeQuoteToken({
      customerUserId: 'cust-1',
      cartId,
      cartRevision: 2,
      currency: 'USD',
      totalAmountMinor: 1000,
      stores: [
        {
          storeId,
          organizationId: 'org-1',
          storeName: 'Store',
          storeSlug: 'store',
          subtotalMinor: 1000,
          items: [
            {
              productId: p1,
              sku: 'A',
              name: 'A',
              quantity: 1,
              unitPriceMinor: 500,
              lineTotalMinor: 500,
            },
            {
              productId: p2,
              sku: 'B',
              name: 'B',
              quantity: 1,
              unitPriceMinor: 500,
              lineTotalMinor: 500,
            },
          ],
        },
      ],
    });

    const differentRevision = computeQuoteToken({
      customerUserId: 'cust-1',
      cartId,
      cartRevision: 4,
      currency: 'USD',
      totalAmountMinor: 1000,
      stores: [
        {
          storeId,
          organizationId: 'org-1',
          storeName: 'Store',
          storeSlug: 'store',
          subtotalMinor: 1000,
          items: [
            {
              productId: p1,
              sku: 'A',
              name: 'A',
              quantity: 1,
              unitPriceMinor: 400,
              lineTotalMinor: 400,
            },
            {
              productId: p2,
              sku: 'B',
              name: 'B',
              quantity: 1,
              unitPriceMinor: 600,
              lineTotalMinor: 600,
            },
          ],
        },
      ],
    });

    expect(tokensMatch(base, swappedPricesSameTotal)).toBe(false);
    expect(tokensMatch(base, differentRevision)).toBe(false);
  });

  it('rejects malformed idempotency headers and mass-assignment fields in checkout body', () => {
    expect(idempotencyKeyHeaderSchema.safeParse('not-a-uuid').success).toBe(
      false,
    );
    expect(idempotencyKeyHeaderSchema.safeParse(undefined).success).toBe(false);
    const id = randomUUID().toUpperCase();
    expect(idempotencyKeyHeaderSchema.parse(id)).toBe(id.toLowerCase());

    const token = `qt_v1_${'a'.repeat(64)}`;
    expect(
      createCheckoutBodySchema.safeParse({ quoteToken: token }).success,
    ).toBe(true);
    for (const invalid of [
      { quoteToken: token, totalAmountMinor: 1 },
      { quoteToken: token, customerUserId: 'evil' },
      { quoteToken: token, status: 'confirmed' },
      { quoteToken: 'bad' },
    ]) {
      expect(createCheckoutBodySchema.safeParse(invalid).success).toBe(false);
    }
  });
});
