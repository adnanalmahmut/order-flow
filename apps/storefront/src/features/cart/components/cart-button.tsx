'use client';

import { useAuth } from '@repo/api-client/auth-controller';
import { Button } from '@repo/ui/components/button';
import { ShoppingBag } from 'lucide-react';
import Link from 'next/link';

import { cartItemCount, useCart } from '../api/cart-queries';

export function CartButton() {
  const auth = useAuth();
  const cart = useCart();
  if (auth.status !== 'authenticated') return null;
  const count = cartItemCount(cart.data);
  return (
    <Button asChild variant="ghost" size="icon" className="relative">
      <Link
        href="/cart"
        aria-label={count > 0 ? `Cart, ${count} items` : 'Cart'}
      >
        <ShoppingBag aria-hidden="true" />
        {count > 0 ? (
          <span
            aria-hidden="true"
            className="absolute -end-0.5 -top-0.5 flex min-w-5 items-center justify-center rounded-full bg-highlight px-1 text-2xs font-bold text-highlight-foreground"
          >
            {count > 99 ? '99+' : count}
          </span>
        ) : null}
      </Link>
    </Button>
  );
}
