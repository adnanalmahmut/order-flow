'use client';

import { describeError, isProblem } from '@repo/api-client/messages';
import type { CustomerCheckoutDto } from '@repo/api-client/model';
import { Button } from '@repo/ui/components/button';
import {
  Card,
  CardContent,
  CardFooter,
  CardHeader,
  CardTitle,
} from '@repo/ui/components/card';
import { DateTime } from '@repo/ui/components/date-time';
import { MoneyText } from '@repo/ui/components/money-text';
import { Spinner } from '@repo/ui/components/spinner';
import { CreditCard } from 'lucide-react';

import { usePayment, useStartPayment } from '../api/order-queries';

/**
 * Payment for an order awaiting payment. Which provider runs is the API's
 * configuration: disabled (explained, never faked), the simulated sandbox
 * (confirmed asynchronously by the provider) or Stripe test mode.
 */
export function PaymentPanel({ order }: { order: CustomerCheckoutDto }) {
  const payment = usePayment(order.id, { poll: true });
  const start = useStartPayment(order.id);
  const unavailable = isProblem(start.error, 'PAYMENT_PROVIDER_UNAVAILABLE');
  const current = payment.data;

  let content;
  if (unavailable) {
    content = (
      <p
        role="status"
        className="rounded-sm bg-info-surface px-3 py-2 text-sm text-info"
      >
        Online payment is not available in this environment. Your items stay
        reserved until <DateTime value={order.reservationExpiresAt} />; unpaid
        orders are released automatically.
      </p>
    );
  } else if (
    current &&
    current.provider !== 'simulated' &&
    current.applicationStatus === 'pending'
  ) {
    content = (
      <p role="status" className="text-sm text-muted-foreground">
        Card payment through Stripe test mode is not available in this
        storefront release.
      </p>
    );
  } else if (current && current.applicationStatus === 'pending') {
    content = (
      <p
        role="status"
        className="flex items-center gap-2 text-sm text-muted-foreground"
      >
        <Spinner /> Payment started. Waiting for the payment provider to confirm
        it — this page updates automatically.
      </p>
    );
  } else if (current && current.applicationStatus === 'rejected') {
    content = (
      <p role="alert" className="text-sm text-danger">
        The payment could not be applied to this order. Any captured amount is
        refunded automatically.
      </p>
    );
  } else {
    content = (
      <p className="text-sm text-muted-foreground">
        Pay{' '}
        <MoneyText
          minor={order.totalAmountMinor}
          className="font-semibold text-foreground"
        />{' '}
        before <DateTime value={order.reservationExpiresAt} /> to confirm the
        order.
      </p>
    );
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle as="h2">Payment</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        {content}
        {start.error && !unavailable ? (
          <p role="alert" className="text-sm text-danger">
            {describeError(start.error)}
          </p>
        ) : null}
      </CardContent>
      {!current && !unavailable ? (
        <CardFooter>
          <Button
            variant="brand"
            pending={start.isPending}
            onClick={() => start.mutate()}
          >
            <CreditCard aria-hidden="true" /> Pay{' '}
            <MoneyText minor={order.totalAmountMinor} />
          </Button>
        </CardFooter>
      ) : null}
    </Card>
  );
}
