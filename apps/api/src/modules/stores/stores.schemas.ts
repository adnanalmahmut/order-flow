import { z } from 'zod';
export const publicStoreSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  slug: z.string(),
  description: z.string(),
  currency: z.literal('USD'),
});
export const managedStoreSchema = publicStoreSchema.extend({
  organizationId: z.string(),
  ownerUserId: z.string(),
  status: z.enum(['draft', 'active', 'suspended']),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
export const storeProfileSchema = z
  .strictObject({
    name: z.string().trim().min(3).max(100).optional(),
    description: z.string().trim().min(10).max(2000).optional(),
  })
  .refine(
    (value) => Object.keys(value).length > 0,
    'Supply a store profile field.',
  );
export const storePageQuery = z.strictObject({
  cursor: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});
export const publicStorePage = z.object({
  items: z.array(publicStoreSchema),
  nextCursor: z.uuid().nullable(),
});
export const managedStorePage = publicStorePage.extend({
  items: z.array(managedStoreSchema),
});
export const storeActionSchema = z.strictObject({}).optional();
