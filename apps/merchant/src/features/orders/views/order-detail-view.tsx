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

import { useWorkspace, workspacePath } from '@/features/workspace';

import { useStoreOrder } from '../api/order-queries';
import { OrderStatusBadge } from '../components/order-status-badge';

export function OrderDetailView({ orderId }: { orderId: string }) {
  const { organizationId } = useWorkspace();
  const order = useStoreOrder(organizationId, orderId);
  if (order.isPending) return <Skeleton className="h-80 w-full" />;
  if (order.isError)
    return (
      <ErrorState
        description={describeError(order.error)}
        requestId={requestIdOf(order.error)}
        onRetry={() => void order.refetch()}
      />
    );
  const data = order.data;
  const timeline: Array<[string, string | null]> = [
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
                link: (
                  <Link
                    href={workspacePath(organizationId, '/orders') as Route}
                  >
                    Orders
                  </Link>
                ),
              },
              { label: data.id.slice(0, 8).toUpperCase() },
            ]}
          />
        }
        title={`Order ${data.id.slice(0, 8).toUpperCase()}`}
        actions={<OrderStatusBadge status={data.status} />}
      />
      <div className="grid gap-6 lg:grid-cols-[1fr_20rem] lg:items-start">
        <Card>
          <CardHeader>
            <CardTitle>Items</CardTitle>
          </CardHeader>
          <CardContent>
            <ul className="divide-y">
              {data.items.map((item) => (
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
            <MoneyText minor={data.subtotalMinor} className="font-semibold" />
          </CardFooter>
        </Card>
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
            <p className="mt-4 text-xs text-muted-foreground">
              Customer contact details and fulfilment are not available in this
              release.
            </p>
          </CardContent>
        </Card>
      </div>
    </>
  );
}
