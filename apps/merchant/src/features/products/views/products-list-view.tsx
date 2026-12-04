'use client';

import { describeError, requestIdOf } from '@repo/api-client/messages';
import type { ManagedProductDto } from '@repo/api-client/model';
import { Button } from '@repo/ui/components/button';
import { Card } from '@repo/ui/components/card';
import { CursorPager } from '@repo/ui/components/cursor-pager';
import { DataTable } from '@repo/ui/components/data-table';
import { DateTime } from '@repo/ui/components/date-time';
import { MoneyText } from '@repo/ui/components/money-text';
import { PageHeader } from '@repo/ui/components/page-header';
import { SearchInput } from '@repo/ui/components/search-input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@repo/ui/components/select';
import { EmptyState, ErrorState } from '@repo/ui/components/states';
import { useCursorPagination } from '@repo/ui/hooks/cursor-pagination';
import { createColumnHelper } from '@tanstack/react-table';
import { Package, Plus } from 'lucide-react';
import type { Route } from 'next';
import Link from 'next/link';
import { useMemo, useState } from 'react';

import { useCan, useWorkspace, workspacePath } from '@/features/workspace';

import {
  useCategories,
  useProducts,
  type ProductListFilters,
} from '../api/product-queries';
import { ProductStatusBadge } from '../components/product-status-badge';

const column = createColumnHelper<ManagedProductDto>();
const ALL = 'all';

export function ProductsListView() {
  const { organizationId } = useWorkspace();
  const canManage = useCan('product', 'manage');
  const [filters, setFilters] = useState<ProductListFilters>({});
  return (
    <>
      <PageHeader
        title="Products"
        description="Draft products are only visible to your team. Publish them to sell."
        actions={
          canManage ? (
            <Button asChild>
              <Link
                href={workspacePath(organizationId, '/products/new') as Route}
              >
                <Plus aria-hidden="true" /> New product
              </Link>
            </Button>
          ) : null
        }
      />
      {/* Keyed by filters: changing them starts again from the first page. */}
      <ProductsTable
        key={JSON.stringify(filters)}
        filters={filters}
        onFiltersChange={setFilters}
      />
    </>
  );
}

function ProductsTable({
  filters,
  onFiltersChange,
}: {
  filters: ProductListFilters;
  onFiltersChange: (filters: ProductListFilters) => void;
}) {
  const { organizationId } = useWorkspace();
  const pager = useCursorPagination();
  const products = useProducts(organizationId, filters, pager.cursor);
  const categories = useCategories();
  const categoryName = useMemo(
    () =>
      Object.fromEntries((categories.data ?? []).map((c) => [c.id, c.name])),
    [categories.data],
  );

  const columns = useMemo(
    () => [
      column.accessor('name', {
        header: 'Product',
        cell: (info) => (
          <div className="flex flex-col">
            <Link
              href={
                workspacePath(
                  organizationId,
                  `/products/${info.row.original.id}`,
                ) as Route
              }
              className="font-semibold text-link hover:underline"
            >
              {info.getValue()}
            </Link>
            <span className="font-mono text-xs text-muted-foreground">
              {info.row.original.sku}
            </span>
          </div>
        ),
      }),
      column.accessor('categoryId', {
        header: 'Category',
        cell: (info) => categoryName[info.getValue()] ?? '—',
      }),
      column.accessor('priceMinor', {
        header: 'Price',
        cell: (info) => <MoneyText minor={info.getValue()} />,
      }),
      column.accessor('status', {
        header: 'Status',
        cell: (info) => <ProductStatusBadge status={info.getValue()} />,
      }),
      column.accessor('updatedAt', {
        header: 'Updated',
        cell: (info) => <DateTime value={info.getValue()} style="date" />,
      }),
    ],
    [organizationId, categoryName],
  );

  return (
    <Card padding="none" className="gap-0">
      <div className="flex flex-wrap items-center gap-3 border-b p-4">
        <SearchInput
          label="Search products"
          placeholder="Search by name or description"
          value={filters.search ?? ''}
          maxLength={120}
          onValueChange={(search) =>
            onFiltersChange({ ...filters, search: search.trim() || undefined })
          }
        />
        <Select
          value={filters.categoryId ?? ALL}
          onValueChange={(value) =>
            onFiltersChange({
              ...filters,
              categoryId: value === ALL ? undefined : value,
            })
          }
        >
          <SelectTrigger className="w-52" aria-label="Category">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ALL}>All categories</SelectItem>
            {(categories.data ?? []).map((category) => (
              <SelectItem key={category.id} value={category.id}>
                {category.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      {products.isError ? (
        <ErrorState
          description={describeError(products.error)}
          requestId={requestIdOf(products.error)}
          onRetry={() => void products.refetch()}
        />
      ) : (
        <div className="px-2">
          <DataTable
            columns={columns}
            data={products.data?.items ?? []}
            caption="Products"
            getRowId={(row) => row.id}
            loading={products.isPending}
            empty={
              <EmptyState
                icon={Package}
                title={
                  filters.search || filters.categoryId
                    ? 'No matching products'
                    : 'No products yet'
                }
                description="Products you create appear here."
              />
            }
          />
        </div>
      )}
      <CursorPager
        className="border-t px-4 pb-4"
        hasPrevious={pager.hasPrevious}
        hasNext={Boolean(products.data?.nextCursor)}
        onPrevious={pager.previous}
        onNext={() => pager.next(products.data?.nextCursor)}
        pending={products.isFetching}
        status={`Page ${pager.page}`}
      />
    </Card>
  );
}
