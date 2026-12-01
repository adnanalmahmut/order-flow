import { describe, expect, it } from 'vitest';
import { productInput, productPatch } from './catalog.schemas.js';
const input = {
  name: 'Red apple',
  sku: 'apples',
  description: 'Fresh fruit',
  priceMinor: 1,
  categoryId: 'cb196691-a9cd-43db-91dc-5a3f5bb1adc3',
};
describe('catalog product input', () => {
  it('accepts integer cents through the PostgreSQL integer maximum', () => {
    expect(productInput.parse({ ...input, priceMinor: 2147483647 }).sku).toBe(
      'APPLES',
    );
    for (const priceMinor of [0, -1, 1.2, 2147483648])
      expect(productInput.safeParse({ ...input, priceMinor }).success).toBe(
        false,
      );
  });
  it('rejects ownership, status and non-HTTPS image metadata', () => {
    for (const field of ['organizationId', 'status', 'storeId', 'currency'])
      expect(productPatch.safeParse({ [field]: 'override' }).success).toBe(
        false,
      );
    expect(
      productPatch.safeParse({ images: [{ url: 'http://example.test/image' }] })
        .success,
    ).toBe(false);
  });
});
