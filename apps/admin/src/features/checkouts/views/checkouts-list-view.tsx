'use client';

import { describeError, requestIdOf } from '@repo/api-client/messages';
import type { AdminCheckoutDto, CheckoutStatus } from '@repo/api-client/model';
import { Card } from '@repo/ui/components/card';
import { CursorPager } from '@repo/ui/components/cursor-pager';
import { DataTable } from '@repo/ui/components/data-table';
import { DateTime } from '@repo/ui/components/date-time';
import { FilterPills } from '@repo/ui/components/filter-pills';
import { MoneyText } from '@repo/ui/components/money-text';
import { PageHeader } from '@repo/ui/components/page-header';
import { EmptyState, ErrorState } from '@repo/ui/components/states';
import { useCursorPagination } from '@repo/ui/hooks/cursor-pagination';
import { createColumnHelper } from '@tanstack/react-table';
import { Receipt } from 'lucide-react';
import type { Route } from 'next';
import Link from 'next/link';
import { useState } from 'react';

import { useCheckouts } from '../api/checkout-queries';
import { CheckoutStatusBadge } from '../components/checkout-status-badge';

const FILTERS: Array<{ value: CheckoutStatus | 'all'; label: string }> = [
  { value: 'all', label: 'All' },
  { value: 'pending_payment', label: 'Awaiting payment' },
  { value: 'confirmed', label: 'Confirmed' },
  { value: 'cancelled', label: 'Cancelled' },
  { value: 'expired', label: 'Expired' },
];

const column = createColumnHelper<AdminCheckoutDto>();

const columns = [
  column.accessor('id', {
    header: 'Order',
    cell: (info) => (
      <Link
        href={`/checkouts/${info.getValue()}` as Route}
        className="font-mono font-semibold text-link hover:underline"
      >
        {info.getValue().slice(0, 8).toUpperCase()}
      </Link>
    ),
  }),
  column.accessor('createdAt', {
    header: 'Placed',
    cell: (info) => <DateTime value={info.getValue()} />,
  }),
  column.accessor('storeOrders', {
    header: 'Stores',
    cell: (info) => info.getValue().length,
  }),
  column.accessor('totalAmountMinor', {
    header: 'Total',
    cell: (info) => <MoneyText minor={info.getValue()} />,
  }),
  column.accessor('status', {
    header: 'Status',
    cell: (info) => <CheckoutStatusBadge status={info.getValue()} />,
  }),
];

export function CheckoutsListView() {
  const [status, setStatus] = useState<CheckoutStatus | 'all'>('all');
  return (
    <>
      <PageHeader
        title="Orders"
        description="Customer checkouts across all stores, newest first. Each can span several stores."
      />
      <FilterPills
        label="Filter orders by status"
        options={FILTERS}
        value={status}
        onChange={setStatus}
        className="mb-4"
      />
      <CheckoutsPage
        key={status}
        status={status === 'all' ? undefined : status}
      />
    </>
  );
}

function CheckoutsPage({ status }: { status?: CheckoutStatus }) {
  const pager = useCursorPagination();
  const checkouts = useCheckouts(status, pager.cursor);
  return (
    <Card padding="none" className="gap-0">
      {checkouts.isError ? (
        <ErrorState
          description={describeError(checkouts.error)}
          requestId={requestIdOf(checkouts.error)}
          onRetry={() => void checkouts.refetch()}
        />
      ) : (
        <div className="px-2">
          <DataTable
            columns={columns}
            data={checkouts.data?.items ?? []}
            caption="Orders"
            getRowId={(row) => row.id}
            loading={checkouts.isPending}
            empty={
              <EmptyState
                icon={Receipt}
                title="No orders here"
                description="Customer orders appear here."
              />
            }
          />
        </div>
      )}
      <CursorPager
        className="border-t px-4 pb-4"
        hasPrevious={pager.hasPrevious}
        hasNext={Boolean(checkouts.data?.nextCursor)}
        onPrevious={pager.previous}
        onNext={() => pager.next(checkouts.data?.nextCursor)}
        pending={checkouts.isFetching}
        status={`Page ${pager.page}`}
      />
    </Card>
  );
}
