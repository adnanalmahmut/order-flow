'use client';

import { describeError, requestIdOf } from '@repo/api-client/messages';
import { Card } from '@repo/ui/components/card';
import { CursorPager } from '@repo/ui/components/cursor-pager';
import { FilterPills } from '@repo/ui/components/filter-pills';
import { PageHeader } from '@repo/ui/components/page-header';
import { ErrorState } from '@repo/ui/components/states';
import { useCursorPagination } from '@repo/ui/hooks/cursor-pagination';
import { useState } from 'react';

import {
  useApplications,
  type ApplicationStatus,
} from '../api/application-queries';
import { ApplicationsTable } from '../components/applications-table';

const FILTERS: Array<{ value: ApplicationStatus | 'all'; label: string }> = [
  { value: 'pending', label: 'Pending review' },
  { value: 'approved', label: 'Approved' },
  { value: 'rejected', label: 'Rejected' },
  { value: 'all', label: 'All' },
];

export function ApplicationsListView() {
  const [status, setStatus] = useState<ApplicationStatus | 'all'>('pending');
  return (
    <>
      <PageHeader
        title="Merchant applications"
        description="Review requests to open a store. Approval creates the merchant's organization and a draft store."
      />
      <FilterPills
        label="Filter applications by status"
        options={FILTERS}
        value={status}
        onChange={setStatus}
        className="mb-4"
      />
      <ApplicationsPage
        key={status}
        status={status === 'all' ? undefined : status}
      />
    </>
  );
}

function ApplicationsPage({ status }: { status?: ApplicationStatus }) {
  const pager = useCursorPagination();
  const applications = useApplications(status, pager.cursor);
  return (
    <Card padding="none" className="gap-0">
      {applications.isError ? (
        <ErrorState
          description={describeError(applications.error)}
          requestId={requestIdOf(applications.error)}
          onRetry={() => void applications.refetch()}
        />
      ) : (
        <div className="px-2">
          <ApplicationsTable
            applications={applications.data?.items ?? []}
            loading={applications.isPending}
          />
        </div>
      )}
      <CursorPager
        className="border-t px-4 pb-4"
        hasPrevious={pager.hasPrevious}
        hasNext={Boolean(applications.data?.nextCursor)}
        onPrevious={pager.previous}
        onNext={() => pager.next(applications.data?.nextCursor)}
        pending={applications.isFetching}
        status={`Page ${pager.page}`}
      />
    </Card>
  );
}
