'use client';

import { useAuth } from '@repo/api-client/auth-controller';
import { describeError, requestIdOf } from '@repo/api-client/messages';
import { Button } from '@repo/ui/components/button';
import { DateTime } from '@repo/ui/components/date-time';
import { MoneyText } from '@repo/ui/components/money-text';
import { Skeleton } from '@repo/ui/components/skeleton';
import { EmptyState, ErrorState } from '@repo/ui/components/states';
import { FilterPills } from '@repo/ui/components/filter-pills';
import { Container, Section } from '@repo/ui/layout/container';
import { PageBand } from '@repo/ui/layout/page-band';
import { Lock, Receipt } from 'lucide-react';
import type { Route } from 'next';
import Link from 'next/link';
import { useState } from 'react';

import { useOrders, type OrderStatus } from '../api/order-queries';
import { OrderStatusBadge } from '../components/order-status-badge';

const FILTERS: Array<{ value: OrderStatus | 'all'; label: string }> = [
  { value: 'all', label: 'All' },
  { value: 'pending_payment', label: 'Awaiting payment' },
  { value: 'confirmed', label: 'Confirmed' },
  { value: 'cancelled', label: 'Cancelled' },
  { value: 'expired', label: 'Expired' },
];

export function OrdersView() {
  const auth = useAuth();
  const [filter, setFilter] = useState<OrderStatus | 'all'>('all');
  const orders = useOrders(filter === 'all' ? undefined : filter);
  const items = orders.data?.pages.flatMap((page) => page.items) ?? [];

  let body;
  if (auth.status === 'anonymous') {
    body = (
      <EmptyState
        icon={Lock}
        title="Sign in to see your orders"
        action={
          <Button
            onClick={() => auth.openAuth({ returnTo: '/account/orders' })}
          >
            Sign in
          </Button>
        }
      />
    );
  } else if (orders.isPending) {
    body = <Skeleton className="h-64 w-full" />;
  } else if (orders.isError) {
    body = (
      <ErrorState
        description={describeError(orders.error)}
        requestId={requestIdOf(orders.error)}
        onRetry={() => void orders.refetch()}
      />
    );
  } else if (items.length === 0) {
    body = (
      <EmptyState
        icon={Receipt}
        title="No orders here"
        description="Orders you place appear here."
        action={
          <Button asChild>
            <Link href="/products">Browse products</Link>
          </Button>
        }
      />
    );
  } else {
    body = (
      <div className="flex flex-col gap-4">
        <ul className="divide-y rounded-md border bg-card">
          {items.map((order) => (
            <li
              key={order.id}
              className="relative flex flex-wrap items-center gap-x-6 gap-y-2 px-5 py-4 hover:bg-muted/60"
            >
              <div className="flex min-w-0 flex-1 flex-col gap-1">
                <Link
                  href={`/account/orders/${order.id}` as Route}
                  className="font-mono text-sm font-semibold after:absolute after:inset-0"
                >
                  {order.id.slice(0, 8).toUpperCase()}
                </Link>
                <p className="text-xs text-muted-foreground">
                  <DateTime value={order.createdAt} /> ·{' '}
                  {order.storeOrders.map((s) => s.storeNameSnapshot).join(', ')}
                </p>
              </div>
              <OrderStatusBadge status={order.status} />
              <MoneyText
                minor={order.totalAmountMinor}
                className="w-24 text-end text-sm font-semibold"
              />
            </li>
          ))}
        </ul>
        {orders.hasNextPage ? (
          <div className="flex justify-center">
            <Button
              variant="outline"
              pending={orders.isFetchingNextPage}
              onClick={() => void orders.fetchNextPage()}
            >
              Load more orders
            </Button>
          </div>
        ) : null}
      </div>
    );
  }

  return (
    <>
      <PageBand
        title="Your orders"
        description="Every order you placed, newest first."
      >
        <FilterPills
          label="Filter orders by status"
          options={FILTERS}
          value={filter}
          onChange={setFilter}
        />
      </PageBand>
      <Section spacing="compact">
        <Container className="flex flex-col gap-6">{body}</Container>
      </Section>
    </>
  );
}
