'use client';

import {
  getMerchantCatalogControllerReadV1QueryKey,
  merchantCatalogControllerArchiveV1,
  merchantCatalogControllerCreateV1,
  merchantCatalogControllerListV1,
  merchantCatalogControllerPublishV1,
  merchantCatalogControllerReadV1,
  merchantCatalogControllerUpdateV1,
} from '@repo/api-client/endpoints/merchant-catalog';
import { publicCatalogControllerCategoriesV1 } from '@repo/api-client/endpoints/public-catalog';
import type {
  CreateProductRequestDto,
  ManagedProductDto,
  UpdateProductRequestDto,
} from '@repo/api-client/model';
import {
  keepPreviousData,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';

export const PRODUCTS_PAGE = 20;

export interface ProductListFilters {
  search?: string;
  categoryId?: string;
}

/** Tenant-scoped keys: every organization has its own cache entries. */
export const productKeys = {
  list: (
    organizationId: string,
    filters: ProductListFilters,
    cursor?: string,
  ) =>
    ['merchant', organizationId, 'products', filters, cursor ?? null] as const,
  all: (organizationId: string) =>
    ['merchant', organizationId, 'products'] as const,
};

export function useProducts(
  organizationId: string,
  filters: ProductListFilters,
  cursor?: string,
) {
  return useQuery({
    queryKey: productKeys.list(organizationId, filters, cursor),
    queryFn: ({ signal }) =>
      merchantCatalogControllerListV1(
        organizationId,
        { ...filters, cursor, limit: PRODUCTS_PAGE },
        { signal },
      ),
    placeholderData: keepPreviousData,
  });
}

export function useProduct(
  organizationId: string,
  productId: string | undefined,
) {
  return useQuery({
    queryKey: getMerchantCatalogControllerReadV1QueryKey(
      organizationId,
      productId ?? '',
    ),
    queryFn: ({ signal }) =>
      merchantCatalogControllerReadV1(organizationId, productId!, { signal }),
    enabled: Boolean(productId),
  });
}

/** Active categories, for assigning products (first 100). */
export function useCategories() {
  return useQuery({
    queryKey: ['catalog', 'categories'],
    queryFn: ({ signal }) =>
      publicCatalogControllerCategoriesV1({ limit: 100 }, { signal }).then(
        (page) => page.items,
      ),
    staleTime: 5 * 60_000,
  });
}

function useProductMutation<T>(
  organizationId: string,
  mutationFn: (variables: T) => Promise<ManagedProductDto>,
) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn,
    onSuccess: (product) => {
      queryClient.setQueryData(
        getMerchantCatalogControllerReadV1QueryKey(organizationId, product.id),
        product,
      );
      void queryClient.invalidateQueries({
        queryKey: productKeys.all(organizationId),
      });
    },
  });
}

export function useCreateProduct(organizationId: string) {
  return useProductMutation(organizationId, (body: CreateProductRequestDto) =>
    merchantCatalogControllerCreateV1(organizationId, body),
  );
}

export function useUpdateProduct(organizationId: string, productId: string) {
  return useProductMutation(organizationId, (body: UpdateProductRequestDto) =>
    merchantCatalogControllerUpdateV1(organizationId, productId, body),
  );
}

export function usePublishProduct(organizationId: string, productId: string) {
  return useProductMutation(organizationId, () =>
    merchantCatalogControllerPublishV1(organizationId, productId, {}),
  );
}

export function useArchiveProduct(organizationId: string, productId: string) {
  return useProductMutation(organizationId, () =>
    merchantCatalogControllerArchiveV1(organizationId, productId, {}),
  );
}
