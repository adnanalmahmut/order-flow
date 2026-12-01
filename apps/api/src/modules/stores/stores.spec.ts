import { describe, it, expect } from 'vitest';
import { storeProfileSchema, storePageQuery } from './stores.schemas.js';
describe('store profile contract', () => {
  it('trims permitted fields and rejects empty or protected updates', () => {
    expect(storeProfileSchema.parse({ name: ' Local Market ' })).toEqual({
      name: 'Local Market',
    });
    for (const key of [
      'status',
      'ownerUserId',
      'organizationId',
      'id',
      'currency',
      'slug',
    ])
      expect(
        storeProfileSchema.safeParse({ name: 'Local Market', [key]: 'changed' })
          .success,
      ).toBe(false);
    expect(storeProfileSchema.safeParse({}).success).toBe(false);
  });
  it('bounds page sizes', () => {
    expect(storePageQuery.parse({}).limit).toBe(20);
    for (const limit of [0, 101, 1.5])
      expect(storePageQuery.safeParse({ limit }).success).toBe(false);
  });
});
