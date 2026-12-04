'use client';

import {
  adminCheckoutsControllerListV1,
  adminCheckoutsControllerReadV1,
  getAdminCheckoutsControllerReadV1QueryKey,
} from '@repo/api-client/endpoints/checkout-administration';
import type { CheckoutStatus } from '@repo/api-client/model';
import { keepPreviousData, useQuery } from '@tanstack/react-query';

export function useCheckouts(
  status: CheckoutStatus | undefined,
  cursor?: string,
  limit = 20,
) {
  return useQuery({
    queryKey: [
      'admin',
      'checkouts',
      'list',
      status ?? 'all',
      cursor ?? null,
      limit,
    ],
    queryFn: ({ signal }) =>
      adminCheckoutsControllerListV1({ status, cursor, limit }, { signal }),
    placeholderData: keepPreviousData,
  });
}

export function useCheckout(id: string) {
  return useQuery({
    queryKey: getAdminCheckoutsControllerReadV1QueryKey(id),
    queryFn: ({ signal }) => adminCheckoutsControllerReadV1(id, { signal }),
  });
}
