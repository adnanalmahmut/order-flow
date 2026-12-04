'use client';

import {
  adminPaymentsControllerListV1,
  adminPaymentsControllerReadV1,
  adminPaymentsControllerReconcileV1,
  getAdminPaymentsControllerReadV1QueryKey,
} from '@repo/api-client/endpoints/payment-administration';
import type { AdminPaymentsControllerListV1Params } from '@repo/api-client/model';
import {
  keepPreviousData,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';

export type PaymentFilter = Pick<
  AdminPaymentsControllerListV1Params,
  'collectionStatus' | 'applicationStatus' | 'reviewRequired'
>;

const all = ['admin', 'payments'] as const;

export function usePayments(
  filter: PaymentFilter,
  cursor?: string,
  limit = 20,
) {
  return useQuery({
    queryKey: [...all, 'list', filter, cursor ?? null, limit],
    queryFn: ({ signal }) =>
      adminPaymentsControllerListV1({ ...filter, cursor, limit }, { signal }),
    placeholderData: keepPreviousData,
  });
}

export function usePayment(id: string) {
  return useQuery({
    queryKey: getAdminPaymentsControllerReadV1QueryKey(id),
    queryFn: ({ signal }) => adminPaymentsControllerReadV1(id, { signal }),
  });
}

/** Queues provider verification; the worker records the outcome on the payment. */
export function useReconcilePayment(id: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => adminPaymentsControllerReconcileV1(id, {}),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: all }),
  });
}
