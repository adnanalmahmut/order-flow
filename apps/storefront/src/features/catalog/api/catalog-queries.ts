import {
  publicCatalogControllerProductsV1,
  publicCatalogControllerStoreProductsV1,
} from '@repo/api-client/endpoints/public-catalog';
import type { PublicProductPageDto } from '@repo/api-client/model';
import { infiniteQueryOptions } from '@tanstack/react-query';

export const PAGE_SIZE = 12;

export interface ProductFilters {
  categoryId?: string;
  search?: string;
  /** Store slug: products of one store. */
  store?: string;
}

/**
 * One query key per filter combination; pages are fetched with the API's
 * cursor. The first page comes from the server render.
 */
export function productPagesOptions(
  filters: ProductFilters,
  firstPage?: PublicProductPageDto,
) {
  return infiniteQueryOptions({
    queryKey: ['catalog', 'products', filters] as const,
    queryFn: ({ pageParam, signal }) => {
      const params = {
        categoryId: filters.categoryId,
        search: filters.search,
        cursor: pageParam,
        limit: PAGE_SIZE,
      };
      return filters.store
        ? publicCatalogControllerStoreProductsV1(filters.store, params, {
            signal,
          })
        : publicCatalogControllerProductsV1(params, { signal });
    },
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    initialData: firstPage
      ? { pages: [firstPage], pageParams: [undefined] }
      : undefined,
  });
}
