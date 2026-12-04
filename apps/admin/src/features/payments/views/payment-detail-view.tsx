'use client';

import { describeError, requestIdOf } from '@repo/api-client/messages';
import type { AdminPaymentDto } from '@repo/api-client/model';
import { Breadcrumb } from '@repo/ui/components/breadcrumb';
import { Button } from '@repo/ui/components/button';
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
import { ErrorState } from '@repo/ui/components/states';
import { toast } from '@repo/ui/components/toaster';
import type { Route } from 'next';
import Link from 'next/link';
import type { ReactNode } from 'react';

import { useCan } from '@/features/console';

import { usePayment, useReconcilePayment } from '../api/payment-queries';
import {
  ApplicationStatusBadge,
  CollectionStatusBadge,
  ReviewBadge,
} from '../components/payment-badges';

const VERIFICATION: Record<
  NonNullable<AdminPaymentDto['verificationStatus']>,
  string
> = {
  queued: 'Queued',
  running: 'Running',
  verified: 'Verified',
  review_required: 'Review required',
};

function Facts({
  items,
}: {
  items: Array<[string, ReactNode | null | undefined]>;
}) {
  return (
    <dl className="grid gap-3 text-sm sm:grid-cols-2">
      {items
        .filter(
          ([, value]) => value !== null && value !== undefined && value !== '',
        )
        .map(([label, value]) => (
          <div key={label} className="flex min-w-0 flex-col gap-0.5">
            <dt className="text-muted-foreground">{label}</dt>
            <dd className="break-words">{value}</dd>
          </div>
        ))}
    </dl>
  );
}

const code = (value: string | null | undefined) =>
  value ? <span className="font-mono text-xs">{value}</span> : null;
const date = (value: string | null | undefined) =>
  value ? <DateTime value={value} /> : null;

export function PaymentDetailView({ paymentId }: { paymentId: string }) {
  const payment = usePayment(paymentId);
  const reconcile = useReconcilePayment(paymentId);
  const canReconcile = useCan('payment', 'reconcile');

  if (payment.isPending) return <Skeleton className="h-96 w-full" />;
  if (payment.isError)
    return (
      <ErrorState
        description={describeError(payment.error)}
        requestId={requestIdOf(payment.error)}
        onRetry={() => void payment.refetch()}
      />
    );
  const data = payment.data;
  const reference = data.id.slice(0, 8).toUpperCase();

  return (
    <>
      <PageHeader
        breadcrumb={
          <Breadcrumb
            items={[
              {
                label: 'Payments',
                link: <Link href={'/payments' as Route}>Payments</Link>,
              },
              { label: reference },
            ]}
          />
        }
        title={`Payment ${reference}`}
        actions={
          <span className="flex flex-wrap gap-1.5">
            <CollectionStatusBadge status={data.collectionStatus} />
            <ApplicationStatusBadge status={data.applicationStatus} />
            {data.reviewRequired ? <ReviewBadge /> : null}
          </span>
        }
      />
      <div className="grid gap-6 lg:grid-cols-[1fr_22rem] lg:items-start">
        <div className="flex flex-col gap-6">
          <Card>
            <CardHeader>
              <CardTitle>Payment</CardTitle>
            </CardHeader>
            <CardContent>
              <Facts
                items={[
                  [
                    'Expected',
                    <MoneyText
                      key="expected"
                      minor={data.expectedAmountMinor}
                    />,
                  ],
                  [
                    'Captured',
                    data.capturedAmountMinor === null ? null : (
                      <MoneyText
                        key="captured"
                        minor={data.capturedAmountMinor}
                      />
                    ),
                  ],
                  [
                    'Provider',
                    data.provider === 'simulated'
                      ? 'Sandbox (simulated)'
                      : 'Stripe test mode',
                  ],
                  ['Provider payment ID', code(data.providerPaymentId)],
                  [
                    'Order',
                    <Link
                      key="order"
                      href={`/checkouts/${data.checkoutId}` as Route}
                      className="font-mono text-xs text-link hover:underline"
                    >
                      {data.checkoutId.slice(0, 8).toUpperCase()}
                    </Link>,
                  ],
                  [
                    'Customer user ID',
                    <Link
                      key="customer"
                      href={`/users/${data.customerUserId}` as Route}
                      className="font-mono text-xs break-all text-link hover:underline"
                    >
                      {data.customerUserId}
                    </Link>,
                  ],
                  ['Created', date(data.createdAt)],
                  ['Captured at', date(data.capturedAt)],
                  ['Applied at', date(data.appliedAt)],
                  ['Cancelled at', date(data.cancelledAt)],
                  ['Rejection reason', code(data.rejectionReasonCode)],
                  ['Review reason', code(data.reviewReasonCode)],
                ]}
              />
            </CardContent>
          </Card>
          {data.refund ? (
            <Card>
              <CardHeader>
                <CardTitle>Compensating refund</CardTitle>
                <CardDescription>
                  Issued automatically when a paid order was cancelled or
                  expired.
                </CardDescription>
              </CardHeader>
              <CardContent>
                <Facts
                  items={[
                    [
                      'Amount',
                      <MoneyText
                        key="amount"
                        minor={data.refund.amountMinor}
                      />,
                    ],
                    ['Status', data.refund.status],
                    [
                      'Reason',
                      data.refund.compensationReason === 'checkout_expired'
                        ? 'Order expired'
                        : 'Order cancelled',
                    ],
                    ['Provider refund ID', code(data.refund.providerRefundId)],
                    ['Succeeded', date(data.refund.succeededAt)],
                    ['Failure', code(data.refund.failureCode)],
                  ]}
                />
              </CardContent>
            </Card>
          ) : null}
          {data.operations.length > 0 ? (
            <Card>
              <CardHeader>
                <CardTitle>Provider operations</CardTitle>
              </CardHeader>
              <CardContent>
                <ul className="divide-y text-sm">
                  {data.operations.map((operation) => (
                    <li
                      key={operation.id}
                      className="flex flex-wrap items-center justify-between gap-2 py-2.5"
                    >
                      <span className="font-mono text-xs">
                        {operation.operationType}
                      </span>
                      <span className="text-muted-foreground">
                        {operation.status} · {operation.attemptCount}{' '}
                        {operation.attemptCount === 1 ? 'attempt' : 'attempts'}
                        {operation.lastErrorCode
                          ? ` · ${operation.lastErrorCode}`
                          : ''}
                      </span>
                    </li>
                  ))}
                </ul>
              </CardContent>
            </Card>
          ) : null}
        </div>
        <Card variant="tinted">
          <CardHeader>
            <CardTitle>Reconciliation</CardTitle>
            <CardDescription>
              Asks the provider for the payment's actual state. The result
              appears here when the check finishes.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <Facts
              items={[
                [
                  'Verification',
                  data.verificationStatus
                    ? VERIFICATION[data.verificationStatus]
                    : 'Not requested',
                ],
                ['Requested', date(data.reconciliationRequestedAt)],
                ['Completed', date(data.verificationCompletedAt)],
                ['Finding', data.verificationReason],
                ['Provider reports', code(data.observedCollectionStatus)],
                ['Provider refund', code(data.observedRefundStatus)],
              ]}
            />
          </CardContent>
          {canReconcile ? (
            <CardFooter className="flex-wrap gap-2">
              <Button
                variant="outline"
                pending={reconcile.isPending}
                onClick={() =>
                  reconcile.mutate(undefined, {
                    onSuccess: () => toast.success('Reconciliation requested'),
                    onError: (error) => toast.error(describeError(error)),
                  })
                }
              >
                Request reconciliation
              </Button>
              <Button
                variant="ghost"
                pending={payment.isFetching}
                onClick={() => void payment.refetch()}
              >
                Refresh
              </Button>
            </CardFooter>
          ) : null}
        </Card>
      </div>
    </>
  );
}
