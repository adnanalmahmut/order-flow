'use client';

import {
  inventoryControllerAdjustV1,
  inventoryControllerHistoryV1,
  inventoryControllerListV1,
  inventoryControllerReadV1,
} from '@repo/api-client/endpoints/inventory';
import { merchantCatalogControllerListV1 } from '@repo/api-client/endpoints/merchant-catalog';
import type { InventoryAdjustmentRequestDto } from '@repo/api-client/model';
import {
  keepPreviousData,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';

const keys = {
  all: (organizationId: string) =>
    ['merchant', organizationId, 'inventory'] as const,
  list: (organizationId: string, cursor?: string) =>
    ['merchant', organizationId, 'inventory', 'list', cursor ?? null] as const,
  stock: (organizationId: string, productId: string) =>
    ['merchant', organizationId, 'inventory', 'stock', productId] as const,
  movements: (organizationId: string, productId: string, cursor?: number) =>
    [
      'merchant',
      organizationId,
      'inventory',
      'movements',
      productId,
      cursor ?? null,
    ] as const,
};

export function useStockLevels(organizationId: string, cursor?: string) {
  return useQuery({
    queryKey: keys.list(organizationId, cursor),
    queryFn: ({ signal }) =>
      inventoryControllerListV1(
        organizationId,
        { cursor, limit: 20 },
        { signal },
      ),
    placeholderData: keepPreviousData,
  });
}

export function useStock(organizationId: string, productId: string) {
  return useQuery({
    queryKey: keys.stock(organizationId, productId),
    queryFn: ({ signal }) =>
      inventoryControllerReadV1(organizationId, productId, { signal }),
  });
}

export function useMovements(
  organizationId: string,
  productId: string,
  cursor?: number,
) {
  return useQuery({
    queryKey: keys.movements(organizationId, productId, cursor),
    queryFn: ({ signal }) =>
      inventoryControllerHistoryV1(
        organizationId,
        productId,
        { cursor, limit: 10 },
        { signal },
      ),
    placeholderData: keepPreviousData,
  });
}

/**
 * Names for stock rows, which carry only product ids: the first 100 products
 * of the organization (the API has no batch lookup).
 */
export function useProductNames(organizationId: string) {
  return useQuery({
    queryKey: ['merchant', organizationId, 'products', 'names'],
    queryFn: ({ signal }) =>
      merchantCatalogControllerListV1(
        organizationId,
        { limit: 100 },
        { signal },
      ).then((page) =>
        Object.fromEntries(
          page.items.map((product) => [
            product.id,
            { name: product.name, sku: product.sku, status: product.status },
          ]),
        ),
      ),
  });
}

export function useAdjustStock(organizationId: string, productId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: InventoryAdjustmentRequestDto) =>
      inventoryControllerAdjustV1(organizationId, productId, body),
    onSuccess: () =>
      queryClient.invalidateQueries({ queryKey: keys.all(organizationId) }),
  });
}
