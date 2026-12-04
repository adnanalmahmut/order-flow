'use client';

import { describeError } from '@repo/api-client/messages';
import type { CartLineDto } from '@repo/api-client/model';
import { Badge } from '@repo/ui/components/badge';
import { Button } from '@repo/ui/components/button';
import { MoneyText } from '@repo/ui/components/money-text';
import { toast } from '@repo/ui/components/toaster';
import { Trash2 } from 'lucide-react';

import { useRemoveItem, useSetQuantity } from '../api/cart-queries';
import { QuantityStepper } from './quantity-stepper';

const AVAILABILITY = {
  available: null,
  insufficient_stock: { tone: 'warning', label: 'Not enough stock' },
  store_unavailable: { tone: 'danger', label: 'Store unavailable' },
  product_unavailable: { tone: 'danger', label: 'No longer available' },
} as const;

export function CartLine({ line }: { line: CartLineDto }) {
  const setQuantity = useSetQuantity();
  const remove = useRemoveItem();
  const busy = setQuantity.isPending || remove.isPending;
  const notice = AVAILABILITY[line.availability];
  const onError = (error: unknown) => toast.error(describeError(error));

  return (
    <li className="flex flex-wrap items-center gap-x-4 gap-y-3 py-4">
      <div className="flex w-full min-w-0 flex-col gap-1 sm:w-auto sm:flex-1">
        <p className="text-sm font-semibold">{line.name}</p>
        <p className="text-xs text-muted-foreground">
          <MoneyText minor={line.unitPriceMinor} /> each · SKU{' '}
          <span className="font-mono">{line.sku}</span>
        </p>
        {notice ? (
          <Badge tone={notice.tone} size="sm">
            {notice.label}
          </Badge>
        ) : null}
      </div>
      <QuantityStepper
        label={`Quantity of ${line.name}`}
        value={line.quantity}
        disabled={busy}
        onChange={(quantity) =>
          setQuantity.mutate(
            { productId: line.productId, quantity },
            { onError },
          )
        }
      />
      <MoneyText
        minor={line.lineTotalMinor}
        className="ms-auto w-24 text-end text-sm font-semibold sm:ms-0"
      />
      <Button
        variant="ghost"
        size="icon-sm"
        aria-label={`Remove ${line.name}`}
        disabled={busy}
        onClick={() => remove.mutate(line.productId, { onError })}
      >
        <Trash2 aria-hidden="true" />
      </Button>
    </li>
  );
}
