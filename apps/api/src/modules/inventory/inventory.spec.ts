import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { InventoryException } from './inventory.exception.js';
import { sortItemsByProductId } from './inventory.repository.js';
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

it('sorts reservation batches deterministically by lowercase product ID', () => {
  const sorted = sortItemsByProductId([
    { productId: 'B0000000-0000-4000-8000-000000000002', n: 2 },
    { productId: 'c0000000-0000-4000-8000-000000000003', n: 3 },
    { productId: 'A0000000-0000-4000-8000-000000000001', n: 1 },
  ]);
  expect(sorted.map((x) => x.n)).toEqual([1, 2, 3]);
  expect(
    new InventoryException('INVENTORY_INSUFFICIENT_STOCK').getStatus(),
  ).toBe(409);
  expect(
    new InventoryException('INVENTORY_RESERVATION_CONFLICT').getStatus(),
  ).toBe(409);
});
