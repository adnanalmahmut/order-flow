'use client';

import { describeError, requestIdOf } from '@repo/api-client/messages';
import type { InventoryStockDto } from '@repo/api-client/model';
import { Badge } from '@repo/ui/components/badge';
import { Card } from '@repo/ui/components/card';
import { CursorPager } from '@repo/ui/components/cursor-pager';
import { DataTable } from '@repo/ui/components/data-table';
import { DateTime } from '@repo/ui/components/date-time';
import { PageHeader } from '@repo/ui/components/page-header';
import { EmptyState, ErrorState } from '@repo/ui/components/states';
import { useCursorPagination } from '@repo/ui/hooks/cursor-pagination';
import { createColumnHelper } from '@tanstack/react-table';
import { Boxes } from 'lucide-react';
import type { Route } from 'next';
import Link from 'next/link';
import { useMemo } from 'react';

import { useWorkspace, workspacePath } from '@/features/workspace';

import { useProductNames, useStockLevels } from '../api/inventory-queries';

const column = createColumnHelper<InventoryStockDto>();

export function InventoryListView() {
  const { organizationId } = useWorkspace();
  const pager = useCursorPagination();
  const stock = useStockLevels(organizationId, pager.cursor);
  const names = useProductNames(organizationId);

  const columns = useMemo(
    () => [
      column.accessor('productId', {
        header: 'Product',
        cell: (info) => {
          const product = names.data?.[info.getValue()];
          return (
            <div className="flex flex-col">
              <Link
                href={
                  workspacePath(
                    organizationId,
                    `/inventory/${info.getValue()}`,
                  ) as Route
                }
                className="font-semibold text-link hover:underline"
              >
                {product?.name ?? 'Product'}
              </Link>
              {product ? (
                <span className="font-mono text-xs text-muted-foreground">
                  {product.sku}
                </span>
              ) : null}
            </div>
          );
        },
      }),
      column.accessor('onHand', {
        header: 'On hand',
        cell: (info) => <span className="tabular-nums">{info.getValue()}</span>,
      }),
      column.accessor('reserved', {
        header: 'Reserved',
        cell: (info) => <span className="tabular-nums">{info.getValue()}</span>,
      }),
      column.accessor('available', {
        header: 'Available',
        cell: (info) =>
          info.getValue() === 0 ? (
            <Badge tone="danger" size="sm">
              Out of stock
            </Badge>
          ) : (
            <span className="tabular-nums">{info.getValue()}</span>
          ),
      }),
      column.accessor('updatedAt', {
        header: 'Last change',
        cell: (info) =>
          info.getValue() ? <DateTime value={info.getValue()!} /> : 'Never',
      }),
    ],
    [organizationId, names.data],
  );

  return (
    <>
      <PageHeader
        title="Inventory"
        description="Reserved units are held by orders awaiting payment."
      />
      <Card padding="none" className="gap-0">
        {stock.isError ? (
          <ErrorState
            description={describeError(stock.error)}
            requestId={requestIdOf(stock.error)}
            onRetry={() => void stock.refetch()}
          />
        ) : (
          <div className="px-2">
            <DataTable
              columns={columns}
              data={stock.data?.items ?? []}
              caption="Stock levels"
              getRowId={(row) => row.productId}
              loading={stock.isPending}
              empty={
                <EmptyState
                  icon={Boxes}
                  title="No stock records yet"
                  description="Products appear here once they exist."
                />
              }
            />
          </div>
        )}
        <CursorPager
          className="border-t px-4 pb-4"
          hasPrevious={pager.hasPrevious}
          hasNext={Boolean(stock.data?.nextCursor)}
          onPrevious={pager.previous}
          onNext={() => pager.next(stock.data?.nextCursor)}
          pending={stock.isFetching}
          status={`Page ${pager.page}`}
        />
      </Card>
    </>
  );
}
