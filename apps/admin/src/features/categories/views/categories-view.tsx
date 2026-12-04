'use client';

import { describeError, requestIdOf } from '@repo/api-client/messages';
import type { CategoryDto } from '@repo/api-client/model';
import { Badge } from '@repo/ui/components/badge';
import { Button } from '@repo/ui/components/button';
import { Card } from '@repo/ui/components/card';
import { CursorPager } from '@repo/ui/components/cursor-pager';
import { DataTable } from '@repo/ui/components/data-table';
import { PageHeader } from '@repo/ui/components/page-header';
import { EmptyState, ErrorState } from '@repo/ui/components/states';
import { useCursorPagination } from '@repo/ui/hooks/cursor-pagination';
import { createColumnHelper } from '@tanstack/react-table';
import { Plus, Tags } from 'lucide-react';
import { useMemo, useState } from 'react';

import { useCan } from '@/features/console';

import { useCategories } from '../api/category-queries';
import { CategoryActions } from '../components/category-actions';
import { CategoryDialog } from '../components/category-dialog';

const column = createColumnHelper<CategoryDto>();

export function CategoriesView() {
  const canManage = useCan('category', 'manage');
  const pager = useCursorPagination();
  const categories = useCategories(pager.cursor);
  const [creating, setCreating] = useState(false);
  const columns = useMemo(
    () => [
      column.accessor('name', {
        header: 'Name',
        cell: (info) => (
          <span className="font-semibold">{info.getValue()}</span>
        ),
      }),
      column.accessor('status', {
        header: 'Status',
        cell: (info) => (
          <Badge
            tone={info.getValue() === 'active' ? 'success' : 'neutral'}
            size="sm"
          >
            {info.getValue() === 'active' ? 'Active' : 'Archived'}
          </Badge>
        ),
      }),
      ...(canManage
        ? [
            column.display({
              id: 'actions',
              header: () => <span className="sr-only">Actions</span>,
              cell: (info) => <CategoryActions category={info.row.original} />,
            }),
          ]
        : []),
    ],
    [canManage],
  );
  return (
    <>
      <PageHeader
        title="Categories"
        description="The shared product categories merchants choose from. Archived categories cannot be restored."
        actions={
          canManage ? (
            <Button onClick={() => setCreating(true)}>
              <Plus aria-hidden="true" /> New category
            </Button>
          ) : null
        }
      />
      <Card padding="none" className="gap-0">
        {categories.isError ? (
          <ErrorState
            description={describeError(categories.error)}
            requestId={requestIdOf(categories.error)}
            onRetry={() => void categories.refetch()}
          />
        ) : (
          <div className="px-2">
            <DataTable
              columns={columns}
              data={categories.data?.items ?? []}
              caption="Categories"
              getRowId={(row) => row.id}
              loading={categories.isPending}
              empty={
                <EmptyState
                  icon={Tags}
                  title="No categories yet"
                  description="Create the first category for merchants to use."
                />
              }
            />
          </div>
        )}
        <CursorPager
          className="border-t px-4 pb-4"
          hasPrevious={pager.hasPrevious}
          hasNext={Boolean(categories.data?.nextCursor)}
          onPrevious={pager.previous}
          onNext={() => pager.next(categories.data?.nextCursor)}
          pending={categories.isFetching}
          status={`Page ${pager.page}`}
        />
      </Card>
      <CategoryDialog open={creating} onOpenChange={setCreating} />
    </>
  );
}
