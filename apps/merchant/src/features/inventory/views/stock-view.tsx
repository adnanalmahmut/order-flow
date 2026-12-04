'use client';

import { describeError, requestIdOf } from '@repo/api-client/messages';
import type { InventoryMovementDto } from '@repo/api-client/model';
import { Badge } from '@repo/ui/components/badge';
import { Breadcrumb } from '@repo/ui/components/breadcrumb';
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from '@repo/ui/components/card';
import { CursorPager } from '@repo/ui/components/cursor-pager';
import { DataTable } from '@repo/ui/components/data-table';
import { DateTime } from '@repo/ui/components/date-time';
import { PageHeader } from '@repo/ui/components/page-header';
import { Skeleton } from '@repo/ui/components/skeleton';
import { EmptyState, ErrorState } from '@repo/ui/components/states';
import { useCursorPagination } from '@repo/ui/hooks/cursor-pagination';
import { createColumnHelper } from '@tanstack/react-table';
import type { Route } from 'next';
import Link from 'next/link';

import { useCan, useWorkspace, workspacePath } from '@/features/workspace';

import {
  useMovements,
  useProductNames,
  useStock,
} from '../api/inventory-queries';
import { AdjustStockForm } from '../components/adjust-stock-form';

const column = createColumnHelper<InventoryMovementDto>();
const columns = [
  column.accessor('createdAt', {
    header: 'When',
    cell: (info) => <DateTime value={info.getValue()} />,
  }),
  column.accessor('quantityChange', {
    header: 'Change',
    cell: (info) => (
      <Badge tone={info.getValue() > 0 ? 'success' : 'warning'} size="sm">
        {info.getValue() > 0 ? `+${info.getValue()}` : info.getValue()}
      </Badge>
    ),
  }),
  column.accessor('afterQuantity', {
    header: 'On hand after',
    cell: (info) => <span className="tabular-nums">{info.getValue()}</span>,
  }),
  column.accessor('reason', {
    header: 'Reason',
    cell: (info) => info.getValue() ?? '—',
  }),
];

export function StockView({ productId }: { productId: string }) {
  const { organizationId } = useWorkspace();
  const canAdjust = useCan('inventory', 'adjust');
  const stock = useStock(organizationId, productId);
  const names = useProductNames(organizationId);
  const pager = useCursorPagination<number>();
  const movements = useMovements(organizationId, productId, pager.cursor);
  const product = names.data?.[productId];

  if (stock.isPending) return <Skeleton className="h-96 w-full" />;
  if (stock.isError)
    return (
      <ErrorState
        description={describeError(stock.error)}
        requestId={requestIdOf(stock.error)}
        onRetry={() => void stock.refetch()}
      />
    );
  const level = stock.data;
  const listPath = workspacePath(organizationId, '/inventory') as Route;

  return (
    <>
      <PageHeader
        breadcrumb={
          <Breadcrumb
            items={[
              {
                label: 'Inventory',
                link: <Link href={listPath}>Inventory</Link>,
              },
              { label: product?.name ?? 'Product' },
            ]}
          />
        }
        title={product?.name ?? 'Stock'}
      />
      <div className="grid gap-6 lg:grid-cols-[1fr_22rem] lg:items-start">
        <div className="flex flex-col gap-6">
          <dl className="grid grid-cols-3 gap-4">
            {[
              ['On hand', level.onHand],
              ['Reserved', level.reserved],
              ['Available', level.available],
            ].map(([label, value]) => (
              <Card key={label} className="gap-1">
                <dt className="text-xs font-medium text-muted-foreground">
                  {label}
                </dt>
                <dd className="text-2xl font-semibold tabular-nums">{value}</dd>
              </Card>
            ))}
          </dl>
          <Card padding="none" className="gap-0">
            <CardHeader className="p-5 pb-2">
              <CardTitle>History</CardTitle>
            </CardHeader>
            <div className="px-2">
              <DataTable
                columns={columns}
                data={movements.data?.items ?? []}
                caption="Stock movements"
                getRowId={(row) => row.id}
                loading={movements.isPending}
                empty={<EmptyState title="No changes yet" />}
              />
            </div>
            <CursorPager
              className="border-t px-4 pb-4"
              hasPrevious={pager.hasPrevious}
              hasNext={movements.data?.nextCursor != null}
              onPrevious={pager.previous}
              onNext={() => pager.next(movements.data?.nextCursor)}
              pending={movements.isFetching}
            />
          </Card>
        </div>
        <Card variant="tinted">
          <CardHeader>
            <CardTitle>Adjust stock</CardTitle>
          </CardHeader>
          <CardContent>
            {canAdjust ? (
              <AdjustStockForm
                organizationId={organizationId}
                productId={productId}
              />
            ) : (
              <p className="text-sm text-muted-foreground">
                Your role can view stock but not change it.
              </p>
            )}
          </CardContent>
        </Card>
      </div>
    </>
  );
}
