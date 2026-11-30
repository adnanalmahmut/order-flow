import { describe, expect, it } from 'vitest';
import { hasDatabaseCode } from './database-errors.js';

describe('hasDatabaseCode', () => {
  it('matches direct database error codes', () => {
    expect(hasDatabaseCode({ code: '23505' }, '23505')).toBe(true);
    expect(hasDatabaseCode({ code: '23505' }, '40001')).toBe(false);
  });

  it('walks nested cause chain up to depth 5', () => {
    const nested = {
      cause: {
        cause: {
          code: '40001',
        },
      },
    };
    expect(hasDatabaseCode(nested, '40001')).toBe(true);
  });

  it('returns false for non-objects or deeper than 5 levels', () => {
    expect(hasDatabaseCode(null, '40001')).toBe(false);
    expect(hasDatabaseCode('err', '40001')).toBe(false);

    const tooDeep = {
      cause: {
        cause: {
          cause: {
            cause: {
              cause: {
                code: '40001',
              },
            },
          },
        },
      },
    };
    expect(hasDatabaseCode(tooDeep, '40001')).toBe(false);
  });
});
