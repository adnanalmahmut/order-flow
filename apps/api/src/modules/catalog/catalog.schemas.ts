import { z } from 'zod';
export const catalogPageQuery = z.strictObject({
  cursor: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});
export const productQuery = catalogPageQuery.extend({
  categoryId: z.uuid().optional(),
  storeId: z.uuid().optional(),
  search: z.string().trim().min(1).max(120).optional(),
});
export const categoryInput = z.strictObject({
  name: z.string().trim().min(2).max(100),
});
export const categorySchema = categoryInput.extend({
  id: z.uuid(),
  status: z.enum(['active', 'archived']),
});
export const categoryPage = z.object({
  items: z.array(categorySchema),
  nextCursor: z.uuid().nullable(),
});
const imageSchema = z.strictObject({
  url: z.url({ protocol: /^https$/ }).max(2000),
  alt: z.string().trim().max(250).nullable().optional(),
});
export const productInput = z.strictObject({
  categoryId: z.uuid(),
  sku: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z0-9][A-Z0-9._-]{0,63}$/),
  name: z.string().trim().min(2).max(160),
  description: z.string().trim().min(1).max(4000),
  priceMinor: z.number().int().min(1).max(2147483647),
  images: z.array(imageSchema).max(8).optional(),
});
export const productPatch = productInput
  .partial()
  .refine((value) => Object.keys(value).length > 0, 'Supply a product field.');
export const publicProductSchema = z.object({
  id: z.uuid(),
  categoryId: z.uuid(),
  storeId: z.uuid(),
  name: z.string(),
  slug: z.string(),
  sku: z.string(),
  description: z.string(),
  priceMinor: z.number().int(),
  currency: z.literal('USD'),
  images: z.array(imageSchema),
});
export const managedProductSchema = publicProductSchema.extend({
  organizationId: z.string(),
  status: z.enum(['draft', 'active', 'archived']),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
export const publicProductsPage = z.object({
  items: z.array(publicProductSchema),
  nextCursor: z.uuid().nullable(),
});
export const managedProductsPage = publicProductsPage.extend({
  items: z.array(managedProductSchema),
});
export const catalogAction = z.strictObject({}).optional();
