'use client';

import { useAuth } from '@repo/api-client/auth-controller';
import { describeError, requestIdOf } from '@repo/api-client/messages';
import { Button } from '@repo/ui/components/button';
import {
  Card,
  CardContent,
  CardFooter,
  CardHeader,
  CardTitle,
} from '@repo/ui/components/card';
import { ConfirmDialog } from '@repo/ui/components/confirm-dialog';
import { MoneyText } from '@repo/ui/components/money-text';
import { Skeleton } from '@repo/ui/components/skeleton';
import { EmptyState, ErrorState } from '@repo/ui/components/states';
import { toast } from '@repo/ui/components/toaster';
import { Container, Section } from '@repo/ui/layout/container';
import { PageBand } from '@repo/ui/layout/page-band';
import { ShoppingBag } from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';

import { cartItemCount, useCart, useClearCart } from '../api/cart-queries';
import { CartLine } from '../components/cart-line';

export function CartView() {
  const auth = useAuth();
  const cart = useCart();
  const clear = useClearCart();
  const [confirmClear, setConfirmClear] = useState(false);

  let body;
  if (auth.status === 'anonymous') {
    body = (
      <EmptyState
        icon={ShoppingBag}
        title="Sign in to see your cart"
        description="Your cart is saved to your account."
        action={
          <Button
            onClick={() =>
              auth.openAuth({
                reason: 'Sign in to see your cart.',
                returnTo: '/cart',
              })
            }
          >
            Sign in
          </Button>
        }
      />
    );
  } else if (cart.isPending) {
    body = <Skeleton className="h-64 w-full" />;
  } else if (cart.isError) {
    body = (
      <ErrorState
        description={describeError(cart.error)}
        requestId={requestIdOf(cart.error)}
        onRetry={() => void cart.refetch()}
      />
    );
  } else if (cartItemCount(cart.data) === 0) {
    body = (
      <EmptyState
        icon={ShoppingBag}
        title="Your cart is empty"
        description="Add products from any store; you pay for everything at once."
        action={
          <Button asChild>
            <Link href="/products">Browse products</Link>
          </Button>
        }
      />
    );
  } else {
    const data = cart.data;
    const blocked = data.stores.some((store) =>
      store.items.some((item) => item.availability !== 'available'),
    );
    body = (
      <div className="grid gap-6 lg:grid-cols-[1fr_22rem] lg:items-start">
        <div className="flex flex-col gap-4">
          {data.stores.map((store) => (
            <Card key={store.storeId}>
              <CardHeader>
                <CardTitle as="h2">
                  <Link
                    href={`/stores/${store.storeSlug}`}
                    className="hover:underline"
                  >
                    {store.storeName}
                  </Link>
                </CardTitle>
              </CardHeader>
              <CardContent>
                <ul className="divide-y">
                  {store.items.map((line) => (
                    <CartLine key={line.id} line={line} />
                  ))}
                </ul>
              </CardContent>
              <CardFooter className="justify-end text-sm">
                Store subtotal{' '}
                <MoneyText
                  minor={store.subtotalMinor}
                  className="font-semibold"
                />
              </CardFooter>
            </Card>
          ))}
          <div>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => setConfirmClear(true)}
            >
              Remove all items
            </Button>
          </div>
        </div>
        <Card variant="tinted" className="lg:sticky lg:top-24">
          <CardHeader>
            <CardTitle as="h2">Order summary</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col gap-3">
            <div className="flex items-center justify-between text-base font-semibold">
              <span>Total</span>
              <MoneyText minor={data.cartTotalMinor} />
            </div>
            <p className="text-xs text-muted-foreground">
              Prices and availability are confirmed again at checkout.
            </p>
            {blocked ? (
              <p
                role="status"
                className="rounded-sm bg-warning-surface px-3 py-2 text-xs text-warning"
              >
                Remove or adjust the highlighted items before checking out.
              </p>
            ) : null}
          </CardContent>
          <CardFooter>
            {blocked ? (
              <Button variant="brand" size="lg" className="w-full" disabled>
                Continue to checkout
              </Button>
            ) : (
              <Button asChild variant="brand" size="lg" className="w-full">
                <Link href="/checkout">Continue to checkout</Link>
              </Button>
            )}
          </CardFooter>
        </Card>
      </div>
    );
  }

  return (
    <>
      <PageBand
        title="Your cart"
        description="Items from every store, checked out together. Prices and stock are confirmed at checkout."
      />
      <Section spacing="compact">
        <Container className="flex flex-col gap-6">{body}</Container>
        <ConfirmDialog
          open={confirmClear}
          onOpenChange={setConfirmClear}
          title="Remove all items?"
          description="This empties your cart. You can add products again at any time."
          confirmLabel="Remove all"
          tone="destructive"
          pending={clear.isPending}
          onConfirm={() =>
            clear.mutate(undefined, {
              onSuccess: () => setConfirmClear(false),
              onError: (error) => toast.error(describeError(error)),
            })
          }
        />
      </Section>
    </>
  );
}
