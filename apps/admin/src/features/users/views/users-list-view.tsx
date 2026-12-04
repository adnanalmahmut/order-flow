'use client';

import { describeError, requestIdOf } from '@repo/api-client/messages';
import { Card } from '@repo/ui/components/card';
import { CursorPager } from '@repo/ui/components/cursor-pager';
import { DataTable } from '@repo/ui/components/data-table';
import { DateTime } from '@repo/ui/components/date-time';
import { PageHeader } from '@repo/ui/components/page-header';
import { SearchInput } from '@repo/ui/components/search-input';
import { EmptyState, ErrorState } from '@repo/ui/components/states';
import { createColumnHelper } from '@tanstack/react-table';
import { Users } from 'lucide-react';
import type { Route } from 'next';
import Link from 'next/link';
import { useState } from 'react';

import { USERS_PAGE, useUsers, type PlatformUser } from '../api/user-queries';
import { BannedBadge, RoleBadge } from '../components/user-badges';

const column = createColumnHelper<PlatformUser>();

const columns = [
  column.accessor('name', {
    header: 'User',
    cell: (info) => (
      <span className="flex min-w-0 flex-col">
        <Link
          href={`/users/${info.row.original.id}` as Route}
          className="font-semibold text-link hover:underline"
        >
          {info.getValue()}
        </Link>
        <span className="truncate text-xs text-muted-foreground">
          {info.row.original.email}
        </span>
      </span>
    ),
  }),
  column.accessor('role', {
    header: 'Role',
    cell: (info) => (
      <span className="flex flex-wrap gap-1.5">
        <RoleBadge role={info.getValue()} />
        {info.row.original.banned ? <BannedBadge /> : null}
      </span>
    ),
  }),
  column.accessor('createdAt', {
    header: 'Joined',
    cell: (info) => (
      <DateTime value={new Date(info.getValue()).toISOString()} style="date" />
    ),
  }),
];

export function UsersListView() {
  const [search, setSearch] = useState('');
  return (
    <>
      <PageHeader
        title="Users"
        description="Everyone with an OrderFlow account. Newest first."
      />
      <SearchInput
        label="Search users by email"
        placeholder="Search by email"
        value={search}
        onValueChange={(value) => setSearch(value.trim())}
        maxLength={254}
        className="mb-4"
      />
      <UsersPage key={search} search={search} />
    </>
  );
}

function UsersPage({ search }: { search: string }) {
  const [page, setPage] = useState(0);
  const users = useUsers(search, page);
  const total = users.data?.total ?? 0;
  return (
    <Card padding="none" className="gap-0">
      {users.isError ? (
        <ErrorState
          description={describeError(users.error)}
          requestId={requestIdOf(users.error)}
          onRetry={() => void users.refetch()}
        />
      ) : (
        <div className="px-2">
          <DataTable
            columns={columns}
            data={users.data?.users ?? []}
            caption="Users"
            getRowId={(row) => row.id}
            loading={users.isPending}
            empty={
              <EmptyState
                icon={Users}
                title="No users found"
                description={
                  search
                    ? 'No account matches that email.'
                    : 'Accounts appear here when people sign up.'
                }
              />
            }
          />
        </div>
      )}
      <CursorPager
        className="border-t px-4 pb-4"
        hasPrevious={page > 0}
        hasNext={(page + 1) * USERS_PAGE < total}
        onPrevious={() => setPage((current) => current - 1)}
        onNext={() => setPage((current) => current + 1)}
        pending={users.isFetching}
        status={`Page ${page + 1} of ${Math.max(1, Math.ceil(total / USERS_PAGE))}`}
      />
    </Card>
  );
}
