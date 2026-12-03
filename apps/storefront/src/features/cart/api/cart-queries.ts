'use client';

import { useAuth } from '@repo/api-client/auth-controller';
import {
  cartControllerClearV1,
  cartControllerPutV1,
  cartControllerReadV1,
  cartControllerRemoveV1,
  getCartControllerReadV1QueryKey,
} from '@repo/api-client/endpoints/cart';
import type { CartDto } from '@repo/api-client/model';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

export const MAX_QUANTITY = 99;
export const cartQueryKey = getCartControllerReadV1QueryKey();

/** The signed-in customer's cart; never requested for visitors. */
export function useCart() {
  const { status } = useAuth();
  return useQuery({
    queryKey: cartQueryKey,
    queryFn: ({ signal }) => cartControllerReadV1({ signal }),
    enabled: status === 'authenticated',
  });
}

export function cartItemCount(cart: CartDto | undefined): number {
  return (
    cart?.stores.reduce(
      (total, store) =>
        total + store.items.reduce((sum, item) => sum + item.quantity, 0),
      0,
    ) ?? 0
  );
}

// Every cart mutation answers with the whole cart: the cache is replaced with
// the API's state, never guessed.
function useCartMutation<TVariables>(
  mutationFn: (variables: TVariables) => Promise<CartDto>,
) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn,
    onSuccess: (cart) => queryClient.setQueryData(cartQueryKey, cart),
  });
}

/** Sets an absolute quantity (the API's semantics). */
export function useSetQuantity() {
  return useCartMutation(
    ({ productId, quantity }: { productId: string; quantity: number }) =>
      cartControllerPutV1(productId, { quantity }),
  );
}

export function useRemoveItem() {
  return useCartMutation((productId: string) =>
    cartControllerRemoveV1(productId, {}),
  );
}

export function useClearCart() {
  return useCartMutation(() => cartControllerClearV1({}));
}
