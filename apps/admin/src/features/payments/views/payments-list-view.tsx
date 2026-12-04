'use client';

import { describeError, requestIdOf } from '@repo/api-client/messages';
import type { AdminPaymentDto } from '@repo/api-client/model';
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
import { CreditCard } from 'lucide-react';
import type { Route } from 'next';
import Link from 'next/link';
import { useState } from 'react';

import { usePayments, type PaymentFilter } from '../api/payment-queries';
import {
  ApplicationStatusBadge,
  CollectionStatusBadge,
  ReviewBadge,
} from '../components/payment-badges';

const FILTERS = {
  all: { label: 'All', filter: {} },
  review: { label: 'Needs review', filter: { reviewRequired: 'true' } },
  awaiting: {
    label: 'Awaiting payment',
    filter: { collectionStatus: 'awaiting_payment' },
  },
  captured: { label: 'Captured', filter: { collectionStatus: 'captured' } },
  cancelled: { label: 'Cancelled', filter: { collectionStatus: 'cancelled' } },
} satisfies Record<string, { label: string; filter: PaymentFilter }>;
type FilterKey = keyof typeof FILTERS;

const column = createColumnHelper<AdminPaymentDto>();

const columns = [
  column.accessor('id', {
    header: 'Payment',
    cell: (info) => (
      <Link
        href={`/payments/${info.getValue()}` as Route}
        className="font-mono font-semibold text-link hover:underline"
      >
        {info.getValue().slice(0, 8).toUpperCase()}
      </Link>
    ),
  }),
  column.accessor('createdAt', {
    header: 'Created',
    cell: (info) => <DateTime value={info.getValue()} />,
  }),
  column.accessor('expectedAmountMinor', {
    header: 'Amount',
    cell: (info) => <MoneyText minor={info.getValue()} />,
  }),
  column.accessor('collectionStatus', {
    header: 'Collection',
    cell: (info) => (
      <span className="flex flex-wrap gap-1.5">
        <CollectionStatusBadge status={info.getValue()} />
        {info.row.original.reviewRequired ? <ReviewBadge /> : null}
      </span>
    ),
  }),
  column.accessor('applicationStatus', {
    header: 'Order',
    cell: (info) => <ApplicationStatusBadge status={info.getValue()} />,
  }),
];

export function PaymentsListView() {
  const [key, setKey] = useState<FilterKey>('all');
  return (
    <>
      <PageHeader
        title="Payments"
        description="Payments recorded for customer orders. Reconciliation asks the provider for the payment's actual state."
      />
      <FilterPills
        label="Filter payments"
        options={(Object.keys(FILTERS) as FilterKey[]).map((value) => ({
          value,
          label: FILTERS[value].label,
        }))}
        value={key}
        onChange={setKey}
        className="mb-4"
      />
      <PaymentsPage key={key} filter={FILTERS[key].filter} />
    </>
  );
}

function PaymentsPage({ filter }: { filter: PaymentFilter }) {
  const pager = useCursorPagination();
  const payments = usePayments(filter, pager.cursor);
  return (
    <Card padding="none" className="gap-0">
      {payments.isError ? (
        <ErrorState
          description={describeError(payments.error)}
          requestId={requestIdOf(payments.error)}
          onRetry={() => void payments.refetch()}
        />
      ) : (
        <div className="px-2">
          <DataTable
            columns={columns}
            data={payments.data?.items ?? []}
            caption="Payments"
            getRowId={(row) => row.id}
            loading={payments.isPending}
            empty={
              <EmptyState
                icon={CreditCard}
                title="No payments here"
                description="Payments appear when customers check out with online payment."
              />
            }
          />
        </div>
      )}
      <CursorPager
        className="border-t px-4 pb-4"
        hasPrevious={pager.hasPrevious}
        hasNext={Boolean(payments.data?.nextCursor)}
        onPrevious={pager.previous}
        onNext={() => pager.next(payments.data?.nextCursor)}
        pending={payments.isFetching}
        status={`Page ${pager.page}`}
      />
    </Card>
  );
}
