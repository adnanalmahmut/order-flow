'use client';

import { describeError, requestIdOf } from '@repo/api-client/messages';
import { Badge } from '@repo/ui/components/badge';
import { Button } from '@repo/ui/components/button';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@repo/ui/components/card';
import { DateTime } from '@repo/ui/components/date-time';
import { Skeleton } from '@repo/ui/components/skeleton';
import { ErrorState } from '@repo/ui/components/states';
import { ThemeToggle } from '@repo/ui/theme/theme-toggle';
import { useState } from 'react';

import { Brand } from '@/components/brand';
import { AccountMenu } from '@/features/auth';

import {
  useApplicationHistory,
  useLatestApplication,
} from '../api/application-queries';
import { ApplicationForm } from '../components/application-form';

const STATUS = {
  pending: { tone: 'info', label: 'Under review' },
  approved: { tone: 'success', label: 'Approved' },
  rejected: { tone: 'danger', label: 'Not approved' },
} as const;

export function ApplyView() {
  const latest = useLatestApplication();
  const history = useApplicationHistory();
  const [reapplying, setReapplying] = useState(false);

  let content;
  if (latest.isPending) {
    content = <Skeleton className="h-80 w-full" />;
  } else if (latest.isError) {
    content = (
      <ErrorState
        description={describeError(latest.error)}
        requestId={requestIdOf(latest.error)}
        onRetry={() => void latest.refetch()}
      />
    );
  } else if (
    !latest.data ||
    (latest.data.status === 'rejected' && reapplying)
  ) {
    content = (
      <Card padding="lg">
        <CardHeader>
          <CardTitle>Apply to open a store</CardTitle>
          <CardDescription>
            The OrderFlow team reviews each application. Approved stores start
            as drafts you publish when ready.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <ApplicationForm onSubmitted={() => setReapplying(false)} />
        </CardContent>
      </Card>
    );
  } else {
    const application = latest.data;
    const status = STATUS[application.status];
    content = (
      <Card padding="lg">
        <CardHeader>
          <CardTitle>{application.proposedStoreName}</CardTitle>
          <CardDescription>
            Submitted <DateTime value={application.createdAt} />
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          <Badge tone={status.tone}>{status.label}</Badge>
          {application.status === 'pending' ? (
            <p className="text-sm text-muted-foreground">
              We will review your application. Check back here for the decision.
            </p>
          ) : null}
          {application.status === 'rejected' ? (
            <>
              <p className="text-sm">
                <span className="font-semibold">Reason: </span>
                {application.rejectionReason}
              </p>
              <div>
                <Button variant="outline" onClick={() => setReapplying(true)}>
                  Submit a new application
                </Button>
              </div>
            </>
          ) : null}
          {application.status === 'approved' ? (
            <>
              <p className="text-sm text-muted-foreground">
                Your store was created as a draft. Add products, then publish
                it.
              </p>
              <div>
                {/* The entry route finds the new organization and opens it. */}
                <Button asChild>
                  <a href="/">Open your store</a>
                </Button>
              </div>
            </>
          ) : null}
        </CardContent>
      </Card>
    );
  }

  const earlier =
    history.data?.items.filter((item) => item.id !== latest.data?.id) ?? [];
  return (
    <div className="min-h-dvh bg-canvas">
      <header className="flex h-nav items-center justify-between border-b bg-background px-4 sm:px-8">
        <Brand />
        <div className="flex items-center gap-2">
          <ThemeToggle />
          <AccountMenu />
        </div>
      </header>
      <main
        id="main"
        className="mx-auto flex w-full max-w-2xl flex-col gap-6 px-4 py-10"
      >
        <h1 className="text-2xl font-semibold tracking-tight">
          Your store application
        </h1>
        {content}
        {earlier.length > 0 ? (
          <section className="flex flex-col gap-3">
            <h2 className="text-base font-semibold">Earlier applications</h2>
            <ul className="divide-y rounded-md border bg-card">
              {earlier.map((item) => (
                <li
                  key={item.id}
                  className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-sm"
                >
                  <span className="font-medium">{item.proposedStoreName}</span>
                  <span className="flex items-center gap-3 text-muted-foreground">
                    <DateTime value={item.createdAt} style="date" />
                    <Badge tone={STATUS[item.status].tone} size="sm">
                      {STATUS[item.status].label}
                    </Badge>
                  </span>
                </li>
              ))}
            </ul>
          </section>
        ) : null}
      </main>
    </div>
  );
}
