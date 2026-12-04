'use client';

import { useAuth } from '@repo/api-client/auth-controller';
import { describeError } from '@repo/api-client/messages';
import { Button } from '@repo/ui/components/button';
import { toast } from '@repo/ui/components/toaster';
import { ShoppingBag } from 'lucide-react';
import { usePathname, useRouter } from 'next/navigation';
import { useState } from 'react';

import { MAX_QUANTITY, useCart, useSetQuantity } from '../api/cart-queries';
import { QuantityStepper } from './quantity-stepper';

export function AddToCart({
  productId,
  productName,
}: {
  productId: string;
  productName: string;
}) {
  const auth = useAuth();
  const router = useRouter();
  const pathname = usePathname();
  const [quantity, setQuantity] = useState(1);
  const cart = useCart();
  const setCartQuantity = useSetQuantity();

  const inCart =
    cart.data?.stores
      .flatMap((store) => store.items)
      .find((item) => item.productId === productId)?.quantity ?? 0;

  const add = () => {
    if (auth.status !== 'authenticated') {
      // The cart belongs to an account. After signing in the visitor returns
      // here and adds again; nothing is replayed automatically.
      auth.openAuth({
        reason: 'Sign in to add items to your cart.',
        returnTo: pathname,
      });
      return;
    }
    const next = Math.min(inCart + quantity, MAX_QUANTITY);
    setCartQuantity.mutate(
      { productId, quantity: next },
      {
        onSuccess: () =>
          toast.success(`${productName} added to your cart`, {
            action: { label: 'View cart', onClick: () => router.push('/cart') },
          }),
        onError: (error) => toast.error(describeError(error)),
      },
    );
  };

  return (
    <div className="flex flex-wrap items-center gap-3">
      <QuantityStepper
        label="Quantity"
        value={quantity}
        onChange={setQuantity}
        disabled={setCartQuantity.isPending}
      />
      <Button
        variant="brand"
        size="lg"
        pending={setCartQuantity.isPending}
        onClick={add}
        disabled={inCart >= MAX_QUANTITY}
      >
        <ShoppingBag aria-hidden="true" /> Add to cart
      </Button>
      {inCart > 0 ? (
        <p className="w-full text-xs text-muted-foreground">
          {inCart} already in your cart.
        </p>
      ) : null}
    </div>
  );
}
