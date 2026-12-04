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
  useReactivateStore,
  useStore,
  useSuspendStore,
} from '../api/store-queries';
import { StoreStatusBadge } from '../components/store-status-badge';

export function StoreDetailView({ storeId }: { storeId: string }) {
  const store = useStore(storeId);
  const suspend = useSuspendStore(storeId);
  const reactivate = useReactivateStore(storeId);
  const canSuspend = useCan('store', 'suspend');
  const canReactivate = useCan('store', 'reactivate');
  const [confirming, setConfirming] = useState<'suspend' | 'reactivate' | null>(
    null,
  );

  if (store.isPending) return <Skeleton className="h-96 w-full" />;
  if (store.isError)
    return (
      <ErrorState
        description={describeError(store.error)}
        requestId={requestIdOf(store.error)}
        onRetry={() => void store.refetch()}
      />
    );
  const data = store.data;
  const mutation = confirming === 'reactivate' ? reactivate : suspend;

  const details: Array<[string, ReactNode]> = [
    [
      'Address',
      <span key="slug" className="font-mono text-xs">
        {data.slug}
      </span>,
    ],
    ['Currency', data.currency],
    ['Created', <DateTime key="created" value={data.createdAt} />],
    ['Last updated', <DateTime key="updated" value={data.updatedAt} />],
    [
      'Organization ID',
      <span key="org" className="font-mono text-xs break-all">
        {data.organizationId}
      </span>,
    ],
    [
      'Owner',
      <Link
        key="owner"
        href={`/users/${data.ownerUserId}` as Route}
        className="font-mono text-xs break-all text-link hover:underline"
      >
        {data.ownerUserId}
      </Link>,
    ],
  ];

  return (
    <>
      <PageHeader
        breadcrumb={
          <Breadcrumb
            items={[
              {
                label: 'Stores',
                link: <Link href={'/stores' as Route}>Stores</Link>,
              },
              { label: data.name },
            ]}
          />
        }
        title={data.name}
        actions={<StoreStatusBadge status={data.status} />}
      />
      <div className="grid gap-6 lg:grid-cols-[1fr_20rem] lg:items-start">
        <Card>
          <CardHeader>
            <CardTitle>Profile</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col gap-5">
            <p className="text-sm whitespace-pre-line">
              {data.description || (
                <span className="text-muted-foreground">No description.</span>
              )}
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
            <CardTitle>Availability</CardTitle>
          </CardHeader>
          <CardContent className="text-sm text-muted-foreground">
            {data.status === 'active'
              ? 'Shoppers can see this store and buy its active products.'
              : null}
            {data.status === 'draft'
              ? 'The merchant has not published this store yet.'
              : null}
            {data.status === 'suspended'
              ? 'Hidden from shoppers. The merchant keeps access to their workspace.'
              : null}
          </CardContent>
          {data.status === 'active' && canSuspend ? (
            <CardFooter>
              <Button
                variant="destructive"
                onClick={() => setConfirming('suspend')}
              >
                Suspend store
              </Button>
            </CardFooter>
          ) : null}
          {data.status === 'suspended' && canReactivate ? (
            <CardFooter>
              <Button onClick={() => setConfirming('reactivate')}>
                Reactivate store
              </Button>
            </CardFooter>
          ) : null}
        </Card>
      </div>
      <ConfirmDialog
        open={confirming !== null}
        onOpenChange={(open) => !open && setConfirming(null)}
        title={
          confirming === 'reactivate'
            ? `Reactivate ${data.name}?`
            : `Suspend ${data.name}?`
        }
        description={
          confirming === 'reactivate'
            ? 'Shoppers can find the store and its active products again.'
            : 'Shoppers can no longer find the store or buy its products.'
        }
        confirmLabel={
          confirming === 'reactivate' ? 'Reactivate store' : 'Suspend store'
        }
        tone={confirming === 'reactivate' ? 'default' : 'destructive'}
        pending={mutation.isPending}
        onConfirm={() =>
          mutation.mutate(undefined, {
            onSuccess: () => {
              toast.success(
                confirming === 'reactivate'
                  ? 'Store reactivated'
                  : 'Store suspended',
              );
              setConfirming(null);
            },
            onError: (error) => {
              setConfirming(null);
              toast.error(describeError(error));
            },
          })
        }
      />
    </>
  );
}
