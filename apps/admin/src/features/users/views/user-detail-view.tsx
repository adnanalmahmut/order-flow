'use client';

import { describeError, requestIdOf } from '@repo/api-client/messages';
import { Breadcrumb } from '@repo/ui/components/breadcrumb';
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from '@repo/ui/components/card';
import { DateTime } from '@repo/ui/components/date-time';
import { PageHeader } from '@repo/ui/components/page-header';
import { Skeleton } from '@repo/ui/components/skeleton';
import { ErrorState } from '@repo/ui/components/states';
import type { Route } from 'next';
import Link from 'next/link';

import { useUser } from '../api/user-queries';
import { AccessCard, RoleCard } from '../components/user-actions';
import { SessionsCard } from '../components/sessions-card';
import { BannedBadge, RoleBadge } from '../components/user-badges';

export function UserDetailView({ userId }: { userId: string }) {
  const user = useUser(userId);
  if (user.isPending) return <Skeleton className="h-96 w-full" />;
  if (user.isError)
    return (
      <ErrorState
        description={describeError(user.error)}
        requestId={requestIdOf(user.error)}
        onRetry={() => void user.refetch()}
      />
    );
  const data = user.data;
  return (
    <>
      <PageHeader
        breadcrumb={
          <Breadcrumb
            items={[
              {
                label: 'Users',
                link: <Link href={'/users' as Route}>Users</Link>,
              },
              { label: data.name },
            ]}
          />
        }
        title={data.name}
        description={data.email}
        actions={
          <span className="flex flex-wrap gap-1.5">
            <RoleBadge role={data.role} />
            {data.banned ? <BannedBadge /> : null}
          </span>
        }
      />
      <div className="grid gap-6 lg:grid-cols-2 lg:items-start">
        <div className="flex flex-col gap-6">
          <Card>
            <CardHeader>
              <CardTitle>Account</CardTitle>
            </CardHeader>
            <CardContent>
              <dl className="grid gap-3 text-sm sm:grid-cols-2">
                <div className="flex flex-col gap-0.5">
                  <dt className="text-muted-foreground">Email verified</dt>
                  <dd>{data.emailVerified ? 'Yes' : 'No'}</dd>
                </div>
                <div className="flex flex-col gap-0.5">
                  <dt className="text-muted-foreground">Joined</dt>
                  <dd>
                    <DateTime value={new Date(data.createdAt).toISOString()} />
                  </dd>
                </div>
                <div className="flex flex-col gap-0.5 sm:col-span-2">
                  <dt className="text-muted-foreground">User ID</dt>
                  <dd className="font-mono text-xs break-all">{data.id}</dd>
                </div>
              </dl>
            </CardContent>
          </Card>
          <AccessCard user={data} />
          <RoleCard user={data} />
        </div>
        <SessionsCard user={data} />
      </div>
    </>
  );
}
