'use client';

import { describeError, requestIdOf } from '@repo/api-client/messages';
import type { ManagedStoreDto } from '@repo/api-client/model';
import { Card } from '@repo/ui/components/card';
import { CursorPager } from '@repo/ui/components/cursor-pager';
import { DataTable } from '@repo/ui/components/data-table';
import { DateTime } from '@repo/ui/components/date-time';
import { PageHeader } from '@repo/ui/components/page-header';
import { EmptyState, ErrorState } from '@repo/ui/components/states';
import { useCursorPagination } from '@repo/ui/hooks/cursor-pagination';
import { createColumnHelper } from '@tanstack/react-table';
import { Store } from 'lucide-react';
import type { Route } from 'next';
import Link from 'next/link';

import { useStores } from '../api/store-queries';
import { StoreStatusBadge } from '../components/store-status-badge';

const column = createColumnHelper<ManagedStoreDto>();

const columns = [
  column.accessor('name', {
    header: 'Store',
    cell: (info) => (
      <Link
        href={`/stores/${info.row.original.id}` as Route}
        className="font-semibold text-link hover:underline"
      >
        {info.getValue()}
      </Link>
    ),
  }),
  column.accessor('slug', {
    header: 'Address',
    cell: (info) => (
      <span className="font-mono text-xs">{info.getValue()}</span>
    ),
  }),
  column.accessor('createdAt', {
    header: 'Created',
    cell: (info) => <DateTime value={info.getValue()} style="date" />,
  }),
  column.accessor('status', {
    header: 'Status',
    cell: (info) => <StoreStatusBadge status={info.getValue()} />,
  }),
];

export function StoresListView() {
  const pager = useCursorPagination();
  const stores = useStores(pager.cursor);
  return (
    <>
      <PageHeader
        title="Stores"
        description="Every store on the platform. Suspending a store hides it and its products from shoppers."
      />
      <Card padding="none" className="gap-0">
        {stores.isError ? (
          <ErrorState
            description={describeError(stores.error)}
            requestId={requestIdOf(stores.error)}
            onRetry={() => void stores.refetch()}
          />
        ) : (
          <div className="px-2">
            <DataTable
              columns={columns}
              data={stores.data?.items ?? []}
              caption="Stores"
              getRowId={(row) => row.id}
              loading={stores.isPending}
              empty={
                <EmptyState
                  icon={Store}
                  title="No stores yet"
                  description="Stores appear here when merchant applications are approved."
                />
              }
            />
          </div>
        )}
        <CursorPager
          className="border-t px-4 pb-4"
          hasPrevious={pager.hasPrevious}
          hasNext={Boolean(stores.data?.nextCursor)}
          onPrevious={pager.previous}
          onNext={() => pager.next(stores.data?.nextCursor)}
          pending={stores.isFetching}
          status={`Page ${pager.page}`}
        />
      </Card>
    </>
  );
}
