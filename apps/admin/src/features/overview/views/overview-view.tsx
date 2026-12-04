'use client';

import { applicationAdminControllerListV1 } from '@repo/api-client/endpoints/merchant-application-administration';
import { adminPaymentsControllerListV1 } from '@repo/api-client/endpoints/payment-administration';
import { describeError } from '@repo/api-client/messages';
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from '@repo/ui/components/card';
import { DateTime } from '@repo/ui/components/date-time';
import { MoneyText } from '@repo/ui/components/money-text';
import { PageHeader } from '@repo/ui/components/page-header';
import { Skeleton } from '@repo/ui/components/skeleton';
import { useQuery } from '@tanstack/react-query';
import type { Route } from 'next';
import Link from 'next/link';
import type { ReactNode } from 'react';

import { useCan } from '@/features/console';

const QUEUE = 5;

function Queue<T extends { id: string }>({
  title,
  description,
  query,
  empty,
  href,
  linkLabel,
  render,
}: {
  title: string;
  description: string;
  query: {
    isPending: boolean;
    isError: boolean;
    error: unknown;
    data?: { items: T[]; nextCursor?: string | null };
  };
  empty: string;
  href: Route;
  linkLabel: string;
  render: (item: T) => ReactNode;
}) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>{title}</CardTitle>
        <CardDescription>{description}</CardDescription>
      </CardHeader>
      <CardContent>
        {query.isPending ? <Skeleton className="h-24 w-full" /> : null}
        {query.isError ? (
          <p role="alert" className="text-sm text-danger">
            {describeError(query.error)}
          </p>
        ) : null}
        {query.data && query.data.items.length === 0 ? (
          <p className="text-sm text-muted-foreground">{empty}</p>
        ) : null}
        {query.data && query.data.items.length > 0 ? (
          <ul className="divide-y text-sm">
            {query.data.items.map((item) => (
              <li
                key={item.id}
                className="flex flex-wrap items-center justify-between gap-2 py-2.5"
              >
                {render(item)}
              </li>
            ))}
          </ul>
        ) : null}
      </CardContent>
      <CardFooter>
        <Link
          href={href}
          className="text-sm font-semibold text-link hover:underline"
        >
          {query.data?.nextCursor ? `${linkLabel} (more waiting)` : linkLabel}
        </Link>
      </CardFooter>
    </Card>
  );
}

export function OverviewView() {
  const canReviewApplications = useCan('merchantApplication', 'list');
  const canReviewPayments = useCan('payment', 'list');
  const applications = useQuery({
    queryKey: ['admin', 'applications', 'list', 'pending', null, QUEUE],
    queryFn: ({ signal }) =>
      applicationAdminControllerListV1(
        { status: 'pending', limit: QUEUE },
        { signal },
      ),
    enabled: canReviewApplications,
  });
  const payments = useQuery({
    queryKey: [
      'admin',
      'payments',
      'list',
      { reviewRequired: 'true' },
      null,
      QUEUE,
    ],
    queryFn: ({ signal }) =>
      adminPaymentsControllerListV1(
        { reviewRequired: 'true', limit: QUEUE },
        { signal },
      ),
    enabled: canReviewPayments,
  });
  return (
    <>
      <PageHeader
        title="Overview"
        description="Work waiting for the platform team."
      />
      <div className="grid gap-6 lg:grid-cols-2">
        {canReviewApplications ? (
          <Queue
            title="Applications to review"
            description="Merchants waiting for a decision."
            query={applications}
            empty="No applications are waiting."
            href={'/applications' as Route}
            linkLabel="All applications"
            render={(application) => (
              <>
                <Link
                  href={`/applications/${application.id}` as Route}
                  className="font-semibold text-link hover:underline"
                >
                  {application.proposedStoreName}
                </Link>
                <span className="text-muted-foreground">
                  <DateTime value={application.createdAt} style="date" />
                </span>
              </>
            )}
          />
        ) : null}
        {canReviewPayments ? (
          <Queue
            title="Payments needing review"
            description="Payments the system could not settle on its own."
            query={payments}
            empty="No payments need review."
            href={'/payments' as Route}
            linkLabel="All payments"
            render={(payment) => (
              <>
                <Link
                  href={`/payments/${payment.id}` as Route}
                  className="font-mono font-semibold text-link hover:underline"
                >
                  {payment.id.slice(0, 8).toUpperCase()}
                </Link>
                <span className="flex items-center gap-3 text-muted-foreground">
                  {payment.reviewReasonCode ? (
                    <span className="font-mono text-xs">
                      {payment.reviewReasonCode}
                    </span>
                  ) : null}
                  <MoneyText minor={payment.expectedAmountMinor} />
                </span>
              </>
            )}
          />
        ) : null}
      </div>
    </>
  );
}
