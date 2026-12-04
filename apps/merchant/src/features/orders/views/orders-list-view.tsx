'use client';

import { describeError, requestIdOf } from '@repo/api-client/messages';
import { Card } from '@repo/ui/components/card';
import { CursorPager } from '@repo/ui/components/cursor-pager';
import { FilterPills } from '@repo/ui/components/filter-pills';
import { PageHeader } from '@repo/ui/components/page-header';
import { ErrorState } from '@repo/ui/components/states';
import { useCursorPagination } from '@repo/ui/hooks/cursor-pagination';
import { useState } from 'react';

import { useWorkspace } from '@/features/workspace';

import { useStoreOrders, type OrderStatus } from '../api/order-queries';
import { OrdersTable } from '../components/orders-table';

const FILTERS: Array<{ value: OrderStatus | 'all'; label: string }> = [
  { value: 'all', label: 'All' },
  { value: 'confirmed', label: 'Confirmed' },
  { value: 'pending_payment', label: 'Awaiting payment' },
  { value: 'cancelled', label: 'Cancelled' },
  { value: 'expired', label: 'Expired' },
];

export function OrdersListView() {
  const [status, setStatus] = useState<OrderStatus | 'all'>('all');
  return (
    <>
      <PageHeader
        title="Orders"
        description="Your store's part of each customer order. Newest first."
      />
      <FilterPills
        label="Filter orders by status"
        options={FILTERS}
        value={status}
        onChange={setStatus}
        className="mb-4"
      />
      <OrdersPage key={status} status={status === 'all' ? undefined : status} />
    </>
  );
}

function OrdersPage({ status }: { status?: OrderStatus }) {
  const { organizationId } = useWorkspace();
  const pager = useCursorPagination();
  const orders = useStoreOrders(organizationId, status, pager.cursor);
  return (
    <Card padding="none" className="gap-0">
      {orders.isError ? (
        <ErrorState
          description={describeError(orders.error)}
          requestId={requestIdOf(orders.error)}
          onRetry={() => void orders.refetch()}
        />
      ) : (
        <div className="px-2">
          <OrdersTable
            organizationId={organizationId}
            orders={orders.data?.items ?? []}
            loading={orders.isPending}
          />
        </div>
      )}
      <CursorPager
        className="border-t px-4 pb-4"
        hasPrevious={pager.hasPrevious}
        hasNext={Boolean(orders.data?.nextCursor)}
        onPrevious={pager.previous}
        onNext={() => pager.next(orders.data?.nextCursor)}
        pending={orders.isFetching}
        status={`Page ${pager.page}`}
      />
    </Card>
  );
}
