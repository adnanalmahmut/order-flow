import { describe, expect, it } from 'vitest';
import { VALIDATION_ERROR_CODES } from './validation-error.js';
import { mapValidationIssues } from './validation-error.mapper.js';

describe('mapValidationIssues', () => {
  it('maps unrecognized_keys from z.strictObject to unknown_field entries', () => {
    const result = mapValidationIssues([
      {
        code: 'unrecognized_keys',
        keys: ['extra', 'another'],
        path: ['profile'],
        message: 'Unrecognized keys',
      },
    ]);

    expect(result).toEqual([
      {
        path: 'profile.extra',
        code: VALIDATION_ERROR_CODES.UNKNOWN_FIELD,
        message: 'Unknown field: extra',
      },
      {
        path: 'profile.another',
        code: VALIDATION_ERROR_CODES.UNKNOWN_FIELD,
        message: 'Unknown field: another',
      },
    ]);
  });

  it('maps root unrecognized_keys without parent prefix', () => {
    const result = mapValidationIssues([
      {
        code: 'unrecognized_keys',
        keys: ['admin'],
        path: [],
        message: 'Unrecognized key',
      },
    ]);

    expect(result).toEqual([
      {
        path: 'admin',
        code: VALIDATION_ERROR_CODES.UNKNOWN_FIELD,
        message: 'Unknown field: admin',
      },
    ]);
  });

  it('maps standard Zod issue codes and formats', () => {
    const result = mapValidationIssues([
      {
        code: 'invalid_format',
        format: 'email',
        path: ['email'],
        message: 'Invalid email',
      },
      {
        code: 'invalid_format',
        format: 'uuid',
        path: [{ key: 'storeId' }],
        message: 'Invalid uuid',
      },
      {
        code: 'invalid_format',
        format: 'url',
        path: ['website'],
        message: 'Invalid url',
      },
      {
        code: 'too_small',
        path: ['quantity'],
        message: 'Too small',
      },
      {
        code: 'invalid_type',
        path: [],
        message: 'Expected object',
      },
    ]);

    expect(result).toEqual([
      {
        path: 'email',
        code: VALIDATION_ERROR_CODES.INVALID_EMAIL,
        message: 'Invalid email',
      },
      {
        path: 'storeId',
        code: VALIDATION_ERROR_CODES.INVALID_UUID,
        message: 'Invalid uuid',
      },
      {
        path: 'website',
        code: VALIDATION_ERROR_CODES.INVALID_URL,
        message: 'Invalid url',
      },
      {
        path: 'quantity',
        code: VALIDATION_ERROR_CODES.TOO_SMALL,
        message: 'Too small',
      },
      {
        path: '$',
        code: VALIDATION_ERROR_CODES.INVALID_TYPE,
        message: 'Expected object',
      },
    ]);
  });
});
