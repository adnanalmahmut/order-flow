'use client';

import { useAuth } from '@repo/api-client/auth-controller';
import { describeError, requestIdOf } from '@repo/api-client/messages';
import { ApiProblem } from '@repo/api-client/problem';
import { Breadcrumb } from '@repo/ui/components/breadcrumb';
import { Button } from '@repo/ui/components/button';
import {
  Card,
  CardContent,
  CardFooter,
  CardHeader,
  CardTitle,
} from '@repo/ui/components/card';
import { ConfirmDialog } from '@repo/ui/components/confirm-dialog';
import { DateTime } from '@repo/ui/components/date-time';
import { MoneyText } from '@repo/ui/components/money-text';
import { Skeleton } from '@repo/ui/components/skeleton';
import { EmptyState, ErrorState } from '@repo/ui/components/states';
import { toast } from '@repo/ui/components/toaster';
import { Container, Section } from '@repo/ui/layout/container';
import { PageBand } from '@repo/ui/layout/page-band';
import { CircleCheck, Lock } from 'lucide-react';
import Link from 'next/link';
import { useState, type ReactNode } from 'react';

import { useCancelOrder, useOrder } from '../api/order-queries';
import { OrderStatusBadge } from '../components/order-status-badge';
import { PaymentPanel } from '../components/payment-panel';

export function OrderView({
  checkoutId,
  placed,
}: {
  checkoutId: string;
  placed: boolean;
}) {
  const auth = useAuth();
  const order = useOrder(checkoutId, { pollWhilePending: true });
  const cancel = useCancelOrder(checkoutId);
  const [confirmCancel, setConfirmCancel] = useState(false);

  if (auth.status === 'anonymous') {
    return (
      <Frame>
        <EmptyState
          icon={Lock}
          title="Sign in to see this order"
          action={
            <Button
              onClick={() =>
                auth.openAuth({ returnTo: `/account/orders/${checkoutId}` })
              }
            >
              Sign in
            </Button>
          }
        />
      </Frame>
    );
  }
  if (order.isPending)
    return (
      <Frame>
        <Skeleton className="h-80 w-full" />
      </Frame>
    );
  if (order.isError) {
    const missing =
      order.error instanceof ApiProblem && order.error.status === 404;
    return (
      <Frame>
        {missing ? (
          <EmptyState
            title="Order not found"
            description="It may belong to another account."
            action={
              <Button asChild variant="outline">
                <Link href="/account/orders">Your orders</Link>
              </Button>
            }
          />
        ) : (
          <ErrorState
            description={describeError(order.error)}
            requestId={requestIdOf(order.error)}
            onRetry={() => void order.refetch()}
          />
        )}
      </Frame>
    );
  }

  const data = order.data;
  return (
    <Frame
      title={`Order ${data.id.slice(0, 8).toUpperCase()}`}
      description={
        <>
          Placed <DateTime value={data.createdAt} />
        </>
      }
      actions={<OrderStatusBadge status={data.status} />}
    >
      {placed && data.status === 'pending_payment' ? (
        <p
          role="status"
          className="flex items-center gap-2 rounded-sm bg-success-surface px-3 py-2 text-sm text-success"
        >
          <CircleCheck aria-hidden="true" className="size-4" /> Order placed.
          Your items are reserved while you pay.
        </p>
      ) : null}
      <div className="grid gap-6 lg:grid-cols-[1fr_22rem] lg:items-start">
        <div className="flex flex-col gap-4">
          {data.storeOrders.map((storeOrder) => (
            <Card key={storeOrder.id}>
              <CardHeader>
                <CardTitle as="h2">{storeOrder.storeNameSnapshot}</CardTitle>
              </CardHeader>
              <CardContent>
                <ul className="divide-y">
                  {storeOrder.items.map((item) => (
                    <li
                      key={item.id}
                      className="flex items-center justify-between gap-3 py-3 text-sm"
                    >
                      <span>
                        <span className="font-semibold">
                          {item.productNameSnapshot}
                        </span>{' '}
                        <span className="text-muted-foreground">
                          × {item.quantity}
                        </span>
                      </span>
                      <MoneyText minor={item.lineTotalMinor} />
                    </li>
                  ))}
                </ul>
              </CardContent>
              <CardFooter className="justify-end text-sm">
                Subtotal{' '}
                <MoneyText
                  minor={storeOrder.subtotalMinor}
                  className="font-semibold"
                />
              </CardFooter>
            </Card>
          ))}
        </div>
        <div className="flex flex-col gap-4 lg:sticky lg:top-24">
          <Card variant="tinted">
            <CardHeader>
              <CardTitle as="h2">Total</CardTitle>
            </CardHeader>
            <CardContent className="flex flex-col gap-2 text-sm">
              <MoneyText
                minor={data.totalAmountMinor}
                className="text-2xl font-semibold"
              />
              {data.confirmedAt ? (
                <p>
                  Confirmed <DateTime value={data.confirmedAt} />
                </p>
              ) : null}
              {data.cancelledAt ? (
                <p>
                  Cancelled <DateTime value={data.cancelledAt} />
                </p>
              ) : null}
              {data.expiredAt ? (
                <p>
                  Expired <DateTime value={data.expiredAt} /> — the reservation
                  ended before payment.
                </p>
              ) : null}
            </CardContent>
          </Card>
          {data.status === 'pending_payment' ? (
            <>
              <PaymentPanel order={data} />
              <Button variant="ghost" onClick={() => setConfirmCancel(true)}>
                Cancel order
              </Button>
            </>
          ) : null}
        </div>
      </div>
      <ConfirmDialog
        open={confirmCancel}
        onOpenChange={setConfirmCancel}
        title="Cancel this order?"
        description="Your reserved items are released. A payment already captured is refunded automatically."
        confirmLabel="Cancel order"
        tone="destructive"
        pending={cancel.isPending}
        onConfirm={() =>
          cancel.mutate(undefined, {
            onSuccess: () => {
              setConfirmCancel(false);
              toast.success('Order cancelled');
            },
            onError: (error) => toast.error(describeError(error)),
          })
        }
      />
    </Frame>
  );
}

function Frame({
  title = 'Order',
  description,
  actions,
  children,
}: {
  title?: string;
  description?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
}) {
  return (
    <>
      <PageBand
        breadcrumb={
          <Breadcrumb
            items={[
              {
                label: 'Your orders',
                link: <Link href="/account/orders">Your orders</Link>,
              },
              { label: title },
            ]}
          />
        }
        title={title}
        description={description}
        actions={actions}
      />
      <Section spacing="compact">
        <Container className="flex flex-col gap-6">{children}</Container>
      </Section>
    </>
  );
}
