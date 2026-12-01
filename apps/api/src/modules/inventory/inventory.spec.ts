import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import {
  adjustmentSchema,
  MAX_STOCK,
  movementQuery,
} from './inventory.schemas.js';
it('requires bounded relative quantities, a valid operation ID and strict input', () => {
  const valid = {
    type: 'increase',
    quantity: MAX_STOCK,
    operationId: randomUUID(),
  };
  expect(adjustmentSchema.safeParse(valid).success).toBe(true);
  for (const extra of [
    { quantity: 0 },
    { quantity: -1 },
    { quantity: 1.5 },
    { quantity: MAX_STOCK + 1 },
    { operationId: 'invalid' },
    { reserved: 1 },
    { reason: ' ' },
  ])
    expect(adjustmentSchema.safeParse({ ...valid, ...extra }).success).toBe(
      false,
    );
  expect(movementQuery.safeParse({ cursor: 0 }).success).toBe(false);
});
