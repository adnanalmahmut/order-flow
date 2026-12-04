'use client';

import { describeError, requestIdOf } from '@repo/api-client/messages';
import { Breadcrumb } from '@repo/ui/components/breadcrumb';
import {
  Card,
  CardContent,
  CardFooter,
  CardHeader,
  CardTitle,
} from '@repo/ui/components/card';
import { DateTime } from '@repo/ui/components/date-time';
import { MoneyText } from '@repo/ui/components/money-text';
import { PageHeader } from '@repo/ui/components/page-header';
import { Skeleton } from '@repo/ui/components/skeleton';
import { ErrorState } from '@repo/ui/components/states';
import type { Route } from 'next';
import Link from 'next/link';

import { useCheckout } from '../api/checkout-queries';
import { CheckoutStatusBadge } from '../components/checkout-status-badge';

export function CheckoutDetailView({ checkoutId }: { checkoutId: string }) {
  const checkout = useCheckout(checkoutId);
  if (checkout.isPending) return <Skeleton className="h-96 w-full" />;
  if (checkout.isError)
    return (
      <ErrorState
        description={describeError(checkout.error)}
        requestId={requestIdOf(checkout.error)}
        onRetry={() => void checkout.refetch()}
      />
    );
  const data = checkout.data;
  const reference = data.id.slice(0, 8).toUpperCase();
  const timeline: Array<[string, string | null | undefined]> = [
    ['Placed', data.createdAt],
    [
      'Payment due by',
      data.status === 'pending_payment' ? data.reservationExpiresAt : null,
    ],
    ['Confirmed', data.confirmedAt],
    ['Cancelled', data.cancelledAt],
    ['Expired', data.expiredAt],
  ];
  return (
    <>
      <PageHeader
        breadcrumb={
          <Breadcrumb
            items={[
              {
                label: 'Orders',
                link: <Link href={'/checkouts' as Route}>Orders</Link>,
              },
              { label: reference },
            ]}
          />
        }
        title={`Order ${reference}`}
        actions={<CheckoutStatusBadge status={data.status} />}
      />
      <div className="grid gap-6 lg:grid-cols-[1fr_20rem] lg:items-start">
        <div className="flex flex-col gap-6">
          {data.storeOrders.map((storeOrder) => (
            <Card key={storeOrder.id}>
              <CardHeader>
                <CardTitle>
                  <Link
                    href={`/stores/${storeOrder.storeId}` as Route}
                    className="text-link hover:underline"
                  >
                    {storeOrder.storeNameSnapshot}
                  </Link>
                </CardTitle>
              </CardHeader>
              <CardContent>
                <ul className="divide-y">
                  {storeOrder.items.map((item) => (
                    <li
                      key={item.id}
                      className="flex flex-wrap items-center justify-between gap-3 py-3 text-sm"
                    >
                      <span>
                        <span className="font-semibold">
                          {item.productNameSnapshot}
                        </span>{' '}
                        <span className="font-mono text-xs text-muted-foreground">
                          {item.skuSnapshot}
                        </span>
                      </span>
                      <span className="flex items-center gap-4">
                        <span className="text-muted-foreground">
                          {item.quantity} ×{' '}
                          <MoneyText minor={item.unitPriceMinor} />
                        </span>
                        <MoneyText
                          minor={item.lineTotalMinor}
                          className="font-semibold"
                        />
                      </span>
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
          <p className="text-end text-base">
            Total{' '}
            <MoneyText
              minor={data.totalAmountMinor}
              className="font-semibold"
            />
          </p>
        </div>
        <Card variant="tinted">
          <CardHeader>
            <CardTitle>Timeline</CardTitle>
          </CardHeader>
          <CardContent>
            <dl className="grid gap-2 text-sm">
              {timeline
                .filter(([, value]) => value)
                .map(([label, value]) => (
                  <div key={label} className="flex justify-between gap-3">
                    <dt className="text-muted-foreground">{label}</dt>
                    <dd>
                      <DateTime value={value!} />
                    </dd>
                  </div>
                ))}
            </dl>
            <dl className="mt-4 grid gap-1 text-sm">
              <dt className="text-muted-foreground">Customer user ID</dt>
              <dd>
                <Link
                  href={`/users/${data.customerUserId}` as Route}
                  className="font-mono text-xs break-all text-link hover:underline"
                >
                  {data.customerUserId}
                </Link>
              </dd>
            </dl>
          </CardContent>
        </Card>
      </div>
    </>
  );
}
