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
export const categoryInput = z
  .strictObject({
    name: z.string().trim().min(2).max(100),
  })
  .meta({ id: 'CategoryRequestDto' });
export const categorySchema = categoryInput
  .extend({
    id: z.uuid(),
    status: z.enum(['active', 'archived']),
  })
  .meta({ id: 'CategoryDto' });
export const categoryPage = z
  .object({
    items: z.array(categorySchema),
    nextCursor: z.uuid().nullable(),
  })
  .meta({ id: 'CategoryPageDto' });
const imageSchema = z
  .strictObject({
    url: z.url({ protocol: /^https$/ }).max(2000),
    alt: z.string().trim().max(250).nullable().optional(),
  })
  .meta({ id: 'ProductImageDto' });
export const productInput = z
  .strictObject({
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
  })
  .meta({ id: 'CreateProductRequestDto' });
export const productPatch = productInput
  .partial()
  .refine((value) => Object.keys(value).length > 0, 'Supply a product field.')
  .meta({ id: 'UpdateProductRequestDto' });
export const publicProductSchema = z
  .object({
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
  })
  .meta({ id: 'PublicProductDto' });
export const managedProductSchema = publicProductSchema
  .extend({
    organizationId: z.string(),
    status: z.enum(['draft', 'active', 'archived']),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
  })
  .meta({ id: 'ManagedProductDto' });
export const publicProductsPage = z
  .object({
    items: z.array(publicProductSchema),
    nextCursor: z.uuid().nullable(),
  })
  .meta({ id: 'PublicProductPageDto' });
export const managedProductsPage = publicProductsPage
  .extend({
    items: z.array(managedProductSchema),
  })
  .meta({ id: 'ManagedProductPageDto' });
export const catalogAction = z.strictObject({}).optional();
