'use client';

import {
  merchantOrdersControllerListV1,
  merchantOrdersControllerReadV1,
} from '@repo/api-client/endpoints/merchant-orders';
import type { MerchantStoreOrderDto } from '@repo/api-client/model';
import { keepPreviousData, useQuery } from '@tanstack/react-query';

export type OrderStatus = MerchantStoreOrderDto['status'];

export function useStoreOrders(
  organizationId: string,
  status: OrderStatus | undefined,
  cursor?: string,
  limit = 20,
) {
  return useQuery({
    queryKey: [
      'merchant',
      organizationId,
      'orders',
      status ?? 'all',
      cursor ?? null,
      limit,
    ],
    queryFn: ({ signal }) =>
      merchantOrdersControllerListV1(
        organizationId,
        { status, cursor, limit },
        { signal },
      ),
    placeholderData: keepPreviousData,
  });
}

export function useStoreOrder(organizationId: string, orderId: string) {
  return useQuery({
    queryKey: ['merchant', organizationId, 'orders', 'detail', orderId],
    queryFn: ({ signal }) =>
      merchantOrdersControllerReadV1(organizationId, orderId, { signal }),
  });
}
