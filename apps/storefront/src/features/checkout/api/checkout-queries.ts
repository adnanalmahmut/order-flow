'use client';

import { checkoutQuoteControllerQuoteV1 } from '@repo/api-client/endpoints/checkout';
import { checkoutActionsControllerCreateV1 } from '@repo/api-client/endpoints/checkouts';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { cartQueryKey } from '@/features/cart';

import { endAttempt, idempotencyKeyFor } from './checkout-attempt';

export const quoteQueryKey = ['checkout', 'quote'] as const;

/** Prices, availability and eligibility for the current cart, signed by the API. */
export function useQuote() {
  return useQuery({
    queryKey: quoteQueryKey,
    // POST, but it only reads: it computes a quote and changes nothing.
    queryFn: () => checkoutQuoteControllerQuoteV1({}),
    staleTime: 0,
    gcTime: 0,
  });
}

/** Never retried automatically; an explicit retry reuses the same key. */
export function usePlaceOrder() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (quoteToken: string) =>
      checkoutActionsControllerCreateV1(
        { quoteToken },
        { 'Idempotency-Key': idempotencyKeyFor(quoteToken) },
      ),
    onSuccess: () => {
      endAttempt();
      void queryClient.invalidateQueries({ queryKey: cartQueryKey });
    },
  });
}
