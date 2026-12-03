import { z } from 'zod';
export const MAX_STOCK = 2147483647;
export const adjustmentSchema = z
  .strictObject({
    operationId: z.uuid().transform((id) => id.toLowerCase()),
    type: z.enum(['increase', 'decrease']),
    quantity: z.number().int().min(1).max(MAX_STOCK),
    reason: z.string().trim().min(1).max(500).optional(),
  })
  .meta({ id: 'InventoryAdjustmentRequestDto' });
export const stockSchema = z
  .object({
    productId: z.uuid(),
    organizationId: z.string(),
    storeId: z.uuid(),
    onHand: z.number().int(),
    reserved: z.number().int(),
    available: z.number().int(),
    version: z.number().int(),
    updatedAt: z.iso.datetime().nullable(),
  })
  .meta({ id: 'InventoryStockDto' });
export const movementSchema = z
  .object({
    id: z.uuid(),
    productId: z.uuid(),
    organizationId: z.string(),
    storeId: z.uuid(),
    operationId: z.uuid(),
    type: z.enum(['increase', 'decrease']),
    quantityChange: z.number().int(),
    beforeQuantity: z.number().int(),
    afterQuantity: z.number().int(),
    version: z.number().int(),
    actorUserId: z.string(),
    reason: z.string().nullable(),
    createdAt: z.iso.datetime(),
  })
  .meta({ id: 'InventoryMovementDto' });
const limit = z.coerce.number().int().min(1).max(100).default(20);
export const inventoryQuery = z.strictObject({
  limit,
  cursor: z.uuid().optional(),
});
export const movementQuery = z.strictObject({
  limit,
  cursor: z.coerce.number().int().min(1).max(MAX_STOCK).optional(),
});
export const inventoryPage = z
  .object({
    items: z.array(stockSchema),
    nextCursor: z.uuid().nullable(),
  })
  .meta({ id: 'InventoryStockPageDto' });
export const movementsPage = z
  .object({
    items: z.array(movementSchema),
    nextCursor: z.number().int().nullable(),
  })
  .meta({ id: 'InventoryMovementPageDto' });
