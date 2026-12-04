import 'server-only';

import {
  publicCatalogControllerCategoriesV1,
  publicCatalogControllerProductsV1,
  publicCatalogControllerReadV1,
  publicCatalogControllerStoreProductsV1,
} from '@repo/api-client/endpoints/public-catalog';
import {
  publicStoresControllerListV1,
  publicStoresControllerReadV1,
} from '@repo/api-client/endpoints/stores';
import type { CategoryDto, PublicStoreDto } from '@repo/api-client/model';
import { ApiProblem } from '@repo/api-client/problem';
import { serverRequestInit } from '@repo/api-client/server';
import { cache } from 'react';

import { PAGE_SIZE, type ProductFilters } from './catalog-queries';

// Server-side reads for public pages, deduplicated within one render.

export const getCategories = cache(async (): Promise<CategoryDto[]> => {
  const page = await publicCatalogControllerCategoriesV1(
    { limit: 100 },
    await serverRequestInit(),
  );
  return page.items;
});

/**
 * The API reads stores by slug only and products carry just a storeId, so
 * store names come from the first page of active stores (capability gap:
 * no store lookup by id).
 */
export const getStoreDirectory = cache(
  async (): Promise<Record<string, PublicStoreDto>> => {
    const page = await publicStoresControllerListV1(
      { limit: 100 },
      await serverRequestInit(),
    );
    return Object.fromEntries(page.items.map((store) => [store.id, store]));
  },
);

export async function getStores(limit = 100) {
  return publicStoresControllerListV1({ limit }, await serverRequestInit());
}

export async function getProductPage(
  filters: ProductFilters,
  limit = PAGE_SIZE,
) {
  const params = {
    categoryId: filters.categoryId,
    search: filters.search,
    limit,
  };
  const init = await serverRequestInit();
  return filters.store
    ? publicCatalogControllerStoreProductsV1(filters.store, params, init)
    : publicCatalogControllerProductsV1(params, init);
}

/** null when the resource does not exist (404), so the page can render notFound(). */
export async function orNull<T>(read: Promise<T>): Promise<T | null> {
  try {
    return await read;
  } catch (error) {
    if (
      error instanceof ApiProblem &&
      (error.status === 404 || error.status === 400)
    )
      return null;
    throw error;
  }
}

export const getStore = cache(async (slug: string) =>
  orNull(publicStoresControllerReadV1(slug, await serverRequestInit())),
);

export const getProduct = cache(async (id: string) =>
  orNull(publicCatalogControllerReadV1(id, await serverRequestInit())),
);
