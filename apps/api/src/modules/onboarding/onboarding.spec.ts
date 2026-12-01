import { describe, expect, it } from 'vitest';
import {
  applicationQuerySchema,
  rejectionSchema,
  submissionSchema,
} from './onboarding.schemas.js';
import { storeSlug } from './onboarding.service.js';
import { rejectOwnerChange } from '../../infrastructure/authentication/auth.factory.js';

describe('merchant validation', () => {
  const input = {
    proposedStoreName: ' Local Market ',
    businessDescription: ' A small shop ',
    countryCode: ' us ',
    contactPhone: '+12025550100',
  };
  it('normalizes submitted fields', () =>
    expect(submissionSchema.parse(input)).toMatchObject({
      proposedStoreName: 'Local Market',
      countryCode: 'US',
      businessDescription: 'A small shop',
    }));
  it.each([
    { countryCode: 'ZZ' },
    { contactPhone: '12025550100' },
    { proposedStoreName: ' a ' },
    { businessDescription: 'small' },
    { status: 'approved' },
  ])('rejects invalid or protected fields', (change) =>
    expect(submissionSchema.safeParse({ ...input, ...change }).success).toBe(
      false,
    ),
  );
  it('validates decision and pagination bounds', () => {
    expect(
      rejectionSchema.safeParse({ rejectionReason: '    x    ' }).success,
    ).toBe(false);
    expect(applicationQuerySchema.parse({})).toEqual({ limit: 20 });
    expect(applicationQuerySchema.safeParse({ limit: 101 }).success).toBe(
      false,
    );
  });
  it('protects ownership in single, combined and array roles', () => {
    for (const role of [
      'owner',
      'admin, owner',
      ['admin', 'owner'],
      ['admin,owner'],
    ])
      expect(() => rejectOwnerChange(role)).toThrow();
    expect(() => rejectOwnerChange('admin,member')).not.toThrow();
  });
});

it('limits slugs after normalization and retains the full uniqueness suffix', () => {
  const id = '01234567-89ab-4cde-89ab-0123456789ab';
  expect(storeSlug('A'.repeat(100), id)).toBe('a'.repeat(83) + '-' + id);
  expect(storeSlug('سوق محلي', id)).toBe('store-' + id);
  expect(storeSlug('🌿🌿🌿', id)).toBe('store-' + id);
  expect(storeSlug(' Épicerie ', id)).toBe('epicerie-' + id);
});
