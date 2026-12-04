'use client';

import { describeError, requestIdOf } from '@repo/api-client/messages';
import { Breadcrumb } from '@repo/ui/components/breadcrumb';
import { Button } from '@repo/ui/components/button';
import {
  Card,
  CardContent,
  CardFooter,
  CardHeader,
  CardTitle,
} from '@repo/ui/components/card';
import { ConfirmDialog } from '@repo/ui/components/confirm-dialog';
import { DateTime } from '@repo/ui/components/date-time';
import { PageHeader } from '@repo/ui/components/page-header';
import { Skeleton } from '@repo/ui/components/skeleton';
import { ErrorState } from '@repo/ui/components/states';
import { toast } from '@repo/ui/components/toaster';
import type { Route } from 'next';
import Link from 'next/link';
import { useState, type ReactNode } from 'react';

import { useCan } from '@/features/console';

import {
  useApplication,
  useApproveApplication,
} from '../api/application-queries';
import { ApplicationStatusBadge } from '../components/application-status-badge';
import { RejectDialog } from '../components/reject-dialog';

export function ApplicationDetailView({
  applicationId,
}: {
  applicationId: string;
}) {
  const application = useApplication(applicationId);
  const approve = useApproveApplication(applicationId);
  const canApprove = useCan('merchantApplication', 'approve');
  const canReject = useCan('merchantApplication', 'reject');
  const [confirmApprove, setConfirmApprove] = useState(false);
  const [rejecting, setRejecting] = useState(false);

  if (application.isPending) return <Skeleton className="h-96 w-full" />;
  if (application.isError)
    return (
      <ErrorState
        description={describeError(application.error)}
        requestId={requestIdOf(application.error)}
        onRetry={() => void application.refetch()}
      />
    );
  const data = application.data;
  const pending = data.status === 'pending';

  const details: Array<[string, ReactNode]> = [
    ['Contact phone', data.contactPhone],
    ['Country', data.countryCode],
    ['Submitted', <DateTime key="submitted" value={data.createdAt} />],
    [
      'Applicant',
      <Link
        key="applicant"
        href={`/users/${data.applicantUserId}` as Route}
        className="font-mono text-xs break-all text-link hover:underline"
      >
        {data.applicantUserId}
      </Link>,
    ],
  ];
  if (data.reviewedAt)
    details.push([
      'Decided',
      <DateTime key="decided" value={data.reviewedAt} />,
    ]);

  return (
    <>
      <PageHeader
        breadcrumb={
          <Breadcrumb
            items={[
              {
                label: 'Applications',
                link: <Link href={'/applications' as Route}>Applications</Link>,
              },
              { label: data.proposedStoreName },
            ]}
          />
        }
        title={data.proposedStoreName}
        actions={<ApplicationStatusBadge status={data.status} />}
      />
      <div className="grid gap-6 lg:grid-cols-[1fr_20rem] lg:items-start">
        <Card>
          <CardHeader>
            <CardTitle>What they sell</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col gap-5">
            <p className="text-sm whitespace-pre-line">
              {data.businessDescription}
            </p>
            <dl className="grid gap-3 text-sm sm:grid-cols-2">
              {details.map(([label, value]) => (
                <div key={label} className="flex flex-col gap-0.5">
                  <dt className="text-muted-foreground">{label}</dt>
                  <dd>{value}</dd>
                </div>
              ))}
            </dl>
          </CardContent>
        </Card>
        <Card variant="tinted">
          <CardHeader>
            <CardTitle>Decision</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col gap-3 text-sm">
            {pending ? (
              <p className="text-muted-foreground">
                Approval creates the merchant's organization and a draft store
                they publish when ready.
              </p>
            ) : null}
            {data.status === 'rejected' ? (
              <p>
                <span className="font-semibold">Reason: </span>
                {data.rejectionReason}
              </p>
            ) : null}
            {data.status === 'approved' && data.approvedStoreId ? (
              <Link
                href={`/stores/${data.approvedStoreId}` as Route}
                className="font-semibold text-link hover:underline"
              >
                View the store
              </Link>
            ) : null}
          </CardContent>
          {pending && (canApprove || canReject) ? (
            <CardFooter className="flex-wrap gap-2">
              {canApprove ? (
                <Button onClick={() => setConfirmApprove(true)}>Approve</Button>
              ) : null}
              {canReject ? (
                <Button variant="outline" onClick={() => setRejecting(true)}>
                  Reject
                </Button>
              ) : null}
            </CardFooter>
          ) : null}
        </Card>
      </div>
      <ConfirmDialog
        open={confirmApprove}
        onOpenChange={setConfirmApprove}
        title={`Approve ${data.proposedStoreName}?`}
        description="This creates the merchant's organization and a draft store. It cannot be undone from here."
        confirmLabel="Approve"
        pending={approve.isPending}
        onConfirm={() =>
          approve.mutate(undefined, {
            onSuccess: () => {
              setConfirmApprove(false);
              toast.success('Application approved');
            },
            onError: (error) => {
              setConfirmApprove(false);
              toast.error(describeError(error));
            },
          })
        }
      />
      <RejectDialog
        applicationId={applicationId}
        open={rejecting}
        onOpenChange={setRejecting}
      />
    </>
  );
}
