import { ApiProblem, networkProblem } from '@repo/api-client/problem';
import { describe, expect, it } from 'vitest';

import { OperationAttempt } from './operation-attempt';

describe('OperationAttempt', () => {
  const ids = () => {
    let n = 0;
    return () => `op-${++n}`;
  };

  it('reuses the id only to retry the same adjustment after an unknown outcome', () => {
    const attempt = new OperationAttempt<{ quantity: number }>(ids());
    expect(attempt.idFor({ quantity: 5 })).toBe('op-1');
    attempt.settle(networkProblem());
    expect(attempt.idFor({ quantity: 5 })).toBe('op-1');
    attempt.settle(new ApiProblem(503, 'X', 'x', 'api'));
    expect(attempt.idFor({ quantity: 5 })).toBe('op-1');
  });

  it('uses a new id after success, a rejection or a different adjustment', () => {
    const attempt = new OperationAttempt<{ quantity: number }>(ids());
    expect(attempt.idFor({ quantity: 5 })).toBe('op-1');
    attempt.settle(null);
    expect(attempt.idFor({ quantity: 5 })).toBe('op-2');
    attempt.settle(
      new ApiProblem(409, 'INVENTORY_ADJUSTMENT_CONFLICT', 'x', 'api'),
    );
    expect(attempt.idFor({ quantity: 5 })).toBe('op-3');
    attempt.settle(networkProblem());
    expect(attempt.idFor({ quantity: 6 })).toBe('op-4');
  });
});
