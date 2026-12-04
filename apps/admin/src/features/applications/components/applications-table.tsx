'use client';

import type { MerchantApplicationDto } from '@repo/api-client/model';
import { DataTable } from '@repo/ui/components/data-table';
import { DateTime } from '@repo/ui/components/date-time';
import { EmptyState } from '@repo/ui/components/states';
import { createColumnHelper } from '@tanstack/react-table';
import { ClipboardList } from 'lucide-react';
import type { Route } from 'next';
import Link from 'next/link';

import { ApplicationStatusBadge } from './application-status-badge';

const column = createColumnHelper<MerchantApplicationDto>();

const columns = [
  column.accessor('proposedStoreName', {
    header: 'Store',
    cell: (info) => (
      <Link
        href={`/applications/${info.row.original.id}` as Route}
        className="font-semibold text-link hover:underline"
      >
        {info.getValue()}
      </Link>
    ),
  }),
  column.accessor('countryCode', { header: 'Country' }),
  column.accessor('createdAt', {
    header: 'Submitted',
    cell: (info) => <DateTime value={info.getValue()} />,
  }),
  column.accessor('status', {
    header: 'Status',
    cell: (info) => <ApplicationStatusBadge status={info.getValue()} />,
  }),
];

export function ApplicationsTable({
  applications,
  loading,
}: {
  applications: MerchantApplicationDto[];
  loading: boolean;
}) {
  return (
    <DataTable
      columns={columns}
      data={applications}
      caption="Merchant applications"
      getRowId={(row) => row.id}
      loading={loading}
      empty={
        <EmptyState
          icon={ClipboardList}
          title="No applications here"
          description="Applications to open a store appear here."
        />
      }
    />
  );
}
