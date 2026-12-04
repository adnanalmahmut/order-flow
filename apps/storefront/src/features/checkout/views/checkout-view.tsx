'use client';

import { useAuth } from '@repo/api-client/auth-controller';
import {
  describeError,
  isProblem,
  requestIdOf,
} from '@repo/api-client/messages';
import { ApiProblem } from '@repo/api-client/problem';
import { Badge } from '@repo/ui/components/badge';
import { Button } from '@repo/ui/components/button';
import {
  Card,
  CardContent,
  CardFooter,
  CardHeader,
  CardTitle,
} from '@repo/ui/components/card';
import { MoneyText } from '@repo/ui/components/money-text';
import { Skeleton } from '@repo/ui/components/skeleton';
import { EmptyState, ErrorState } from '@repo/ui/components/states';
import { Container, Section } from '@repo/ui/layout/container';
import { PageBand } from '@repo/ui/layout/page-band';
import { Lock } from 'lucide-react';
import type { Route } from 'next';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import type { ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';

import { endAttempt } from '../api/checkout-attempt';
import {
  quoteQueryKey,
  usePlaceOrder,
  useQuote,
} from '../api/checkout-queries';

const REASONS: Record<string, string> = {
  empty_cart: 'Your cart is empty.',
  product_unavailable: 'Some products are no longer available.',
  store_unavailable: 'A store in your cart is not accepting orders.',
  insufficient_stock: 'Some products do not have enough stock.',
};

export function CheckoutView() {
  const auth = useAuth();
  const router = useRouter();
  const queryClient = useQueryClient();
  const quote = useQuote();
  const place = usePlaceOrder();

  if (auth.status === 'anonymous') {
    return (
      <Shell>
        <EmptyState
          icon={Lock}
          title="Sign in to check out"
          action={
            <Button
              onClick={() =>
                auth.openAuth({
                  reason: 'Sign in to check out.',
                  returnTo: '/checkout',
                })
              }
            >
              Sign in
            </Button>
          }
        />
      </Shell>
    );
  }
  if (quote.isPending)
    return (
      <Shell>
        <Skeleton className="h-72 w-full" />
      </Shell>
    );
  if (quote.isError)
    return (
      <Shell>
        <ErrorState
          description={describeError(quote.error)}
          requestId={requestIdOf(quote.error)}
          onRetry={() => void quote.refetch()}
        />
      </Shell>
    );

  const data = quote.data;
  const requote = () => {
    endAttempt();
    place.reset();
    void queryClient.invalidateQueries({ queryKey: quoteQueryKey });
  };
  const placeOrder = () => {
    if (!data.quoteToken) return;
    place.mutate(data.quoteToken, {
      onSuccess: (checkout) =>
        router.push(`/account/orders/${checkout.id}?placed=1` as Route),
      onError: (error) => {
        // A changed quote or a conflicting attempt starts over with a new quote.
        if (
          isProblem(error, 'CHECKOUT_QUOTE_CHANGED') ||
          isProblem(error, 'CHECKOUT_IDEMPOTENCY_CONFLICT')
        )
          requote();
      },
    });
  };
  // Only a lost response is retried with the same key; the API answers a
  // replay with the original order.
  const retryable =
    place.error instanceof ApiProblem && place.error.isServerError;

  return (
    <Shell>
      <div className="grid gap-6 lg:grid-cols-[1fr_22rem] lg:items-start">
        <div className="flex flex-col gap-4">
          {data.stores.map((store) => (
            <Card key={store.storeId}>
              <CardHeader>
                <CardTitle as="h2">{store.storeName}</CardTitle>
              </CardHeader>
              <CardContent>
                <ul className="divide-y">
                  {store.items.map((item) => (
                    <li
                      key={item.productId}
                      className="flex flex-wrap items-center justify-between gap-2 py-3 text-sm"
                    >
                      <span className="flex items-center gap-2">
                        <span className="font-semibold">{item.name}</span>
                        <span className="text-muted-foreground">
                          × {item.quantity}
                        </span>
                        {item.availability !== 'available' ? (
                          <Badge tone="danger" size="sm">
                            Unavailable
                          </Badge>
                        ) : null}
                      </span>
                      <MoneyText
                        minor={item.lineTotalMinor}
                        className="font-semibold"
                      />
                    </li>
                  ))}
                </ul>
              </CardContent>
              <CardFooter className="justify-end text-sm">
                Subtotal{' '}
                <MoneyText
                  minor={store.subtotalMinor}
                  className="font-semibold"
                />
              </CardFooter>
            </Card>
          ))}
        </div>
        <Card variant="tinted" className="lg:sticky lg:top-24">
          <CardHeader>
            <CardTitle as="h2">Order total</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col gap-3">
            <MoneyText
              minor={data.totalAmountMinor}
              className="text-2xl font-semibold"
            />
            <p className="text-xs text-muted-foreground">
              Placing the order reserves your items for 15 minutes while you
              pay. Each store receives its own part of the order.
            </p>
            {!data.eligible ? (
              <div
                role="alert"
                className="flex flex-col gap-1 rounded-sm bg-warning-surface px-3 py-2 text-xs text-warning"
              >
                {data.reasons.map((reason) => (
                  <span key={reason}>
                    {REASONS[reason] ??
                      'This order cannot be placed right now.'}
                  </span>
                ))}
              </div>
            ) : null}
            {place.error ? (
              <p
                role="alert"
                className="rounded-sm bg-danger-surface px-3 py-2 text-xs text-danger"
              >
                {describeError(place.error)}
              </p>
            ) : null}
          </CardContent>
          <CardFooter className="flex-col items-stretch gap-2">
            {data.eligible && data.quoteToken ? (
              <Button
                variant="brand"
                size="lg"
                pending={place.isPending}
                onClick={placeOrder}
              >
                {retryable ? 'Try placing the order again' : 'Place order'}
              </Button>
            ) : (
              <Button asChild variant="outline" size="lg">
                <Link href="/cart">Review your cart</Link>
              </Button>
            )}
          </CardFooter>
        </Card>
      </div>
    </Shell>
  );
}

function Shell({ children }: { children: ReactNode }) {
  return (
    <>
      <PageBand
        title="Checkout"
        description="Review your order, then place it once for every store."
      />
      <Section spacing="compact">
        <Container className="flex flex-col gap-6">{children}</Container>
      </Section>
    </>
  );
}
