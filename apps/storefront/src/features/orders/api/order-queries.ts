'use client';

import {
  checkoutActionsControllerCancelV1,
  customerCheckoutsControllerListV1,
  customerCheckoutsControllerReadV1,
  getCustomerCheckoutsControllerReadV1QueryKey,
} from '@repo/api-client/endpoints/checkouts';
import {
  customerPaymentsControllerInitiateV1,
  customerPaymentsControllerReadForCheckoutV1,
} from '@repo/api-client/endpoints/payments';
import type { CustomerCheckoutDto } from '@repo/api-client/model';
import { ApiProblem } from '@repo/api-client/problem';
import {
  infiniteQueryOptions,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';

export type OrderStatus = CustomerCheckoutDto['status'];

export function orderPagesOptions(status?: OrderStatus) {
  return infiniteQueryOptions({
    queryKey: ['orders', 'list', status ?? 'all'] as const,
    queryFn: ({ pageParam, signal }) =>
      customerCheckoutsControllerListV1(
        { status, cursor: pageParam, limit: 10 },
        { signal },
      ),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.nextCursor ?? undefined,
  });
}

export function useOrders(status?: OrderStatus) {
  return useInfiniteQuery(orderPagesOptions(status));
}

export function useOrder(
  checkoutId: string,
  { pollWhilePending = false } = {},
) {
  return useQuery({
    queryKey: getCustomerCheckoutsControllerReadV1QueryKey(checkoutId),
    queryFn: ({ signal }) =>
      customerCheckoutsControllerReadV1(checkoutId, { signal }),
    // While a payment settles, the order confirms asynchronously (webhook or
    // reconciliation), so keep checking at a modest pace.
    refetchInterval: (query) =>
      pollWhilePending && query.state.data?.status === 'pending_payment'
        ? 3000
        : false,
  });
}

const paymentKey = (checkoutId: string) =>
  ['orders', checkoutId, 'payment'] as const;

/** The order's payment, or null when none was started yet (404). */
export function usePayment(checkoutId: string, { poll = false } = {}) {
  return useQuery({
    queryKey: paymentKey(checkoutId),
    queryFn: async ({ signal }) => {
      try {
        return await customerPaymentsControllerReadForCheckoutV1(checkoutId, {
          signal,
        });
      } catch (error) {
        if (error instanceof ApiProblem && error.status === 404) return null;
        throw error;
      }
    },
    refetchInterval: (query) => {
      const payment = query.state.data;
      return poll && payment && payment.applicationStatus === 'pending'
        ? 3000
        : false;
    },
  });
}

export function useStartPayment(checkoutId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    // Idempotent per order on the API side: a repeat returns the existing payment.
    mutationFn: () => customerPaymentsControllerInitiateV1(checkoutId, {}),
    onSuccess: (result) =>
      queryClient.setQueryData(paymentKey(checkoutId), result.payment),
  });
}

export function useCancelOrder(checkoutId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => checkoutActionsControllerCancelV1(checkoutId, {}),
    onSuccess: () => {
      void queryClient.invalidateQueries({
        queryKey: getCustomerCheckoutsControllerReadV1QueryKey(checkoutId),
      });
      void queryClient.invalidateQueries({ queryKey: ['orders', 'list'] });
    },
  });
}
