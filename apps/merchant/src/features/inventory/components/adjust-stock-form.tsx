'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import { describeError, fieldErrorsOf } from '@repo/api-client/messages';
import {
  inventoryControllerAdjustV1BodyQuantityMax as QUANTITY_MAX,
  inventoryControllerAdjustV1BodyReasonMax as REASON_MAX,
} from '@repo/api-client/schemas/inventory';
import { Button } from '@repo/ui/components/button';
import {
  Form,
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from '@repo/ui/components/form';
import { Input } from '@repo/ui/components/input';
import { Label } from '@repo/ui/components/label';
import { RadioGroup, RadioGroupItem } from '@repo/ui/components/radio-group';
import { toast } from '@repo/ui/components/toaster';
import { useRef, useState } from 'react';
import { useForm } from 'react-hook-form';
import { z } from 'zod';

import { useAdjustStock } from '../api/inventory-queries';
import { OperationAttempt } from '../utils/operation-attempt';

const schema = z.object({
  type: z.enum(['increase', 'decrease']),
  quantity: z.coerce
    .number<string>()
    .int('Use a whole number.')
    .min(1, 'Use at least 1.')
    .max(QUANTITY_MAX, 'That quantity is too large.'),
  reason: z
    .string()
    .trim()
    .max(REASON_MAX, `Use at most ${REASON_MAX} characters.`),
});
type Input = z.input<typeof schema>;
type Values = z.output<typeof schema>;

export function AdjustStockForm({
  organizationId,
  productId,
}: {
  organizationId: string;
  productId: string;
}) {
  const adjust = useAdjustStock(organizationId, productId);
  const attempt = useRef(
    new OperationAttempt<Omit<Values, 'reason'> & { reason?: string }>(),
  );
  const [error, setError] = useState<string | null>(null);
  const form = useForm<Input, unknown, Values>({
    resolver: zodResolver(schema),
    defaultValues: { type: 'increase', quantity: '1', reason: '' },
  });

  const submit = (values: Values) => {
    setError(null);
    const body = {
      type: values.type,
      quantity: values.quantity,
      reason: values.reason || undefined,
    };
    adjust.mutate(
      { operationId: attempt.current.idFor(body), ...body },
      {
        onSuccess: () => {
          attempt.current.settle(null);
          form.reset({ type: values.type, quantity: '1', reason: '' });
          toast.success('Stock updated');
        },
        onError: (failure) => {
          attempt.current.settle(failure);
          const fields = fieldErrorsOf(failure);
          fields.forEach(
            ({ path, message }) =>
              (path === 'quantity' || path === 'reason') &&
              form.setError(path, { message }),
          );
          if (fields.length === 0) setError(describeError(failure));
        },
      },
    );
  };

  return (
    <Form {...form}>
      <form
        noValidate
        className="grid gap-4"
        onSubmit={(event) => void form.handleSubmit(submit)(event)}
      >
        {error ? (
          <p
            role="alert"
            className="rounded-sm bg-danger-surface px-3 py-2 text-sm text-danger"
          >
            {error}
          </p>
        ) : null}
        <FormField
          control={form.control}
          name="type"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Change</FormLabel>
              <FormControl>
                <RadioGroup
                  value={field.value}
                  onValueChange={field.onChange}
                  className="flex gap-6"
                >
                  <div className="flex items-center gap-2">
                    <RadioGroupItem value="increase" id="adjust-increase" />
                    <Label htmlFor="adjust-increase">Add stock</Label>
                  </div>
                  <div className="flex items-center gap-2">
                    <RadioGroupItem value="decrease" id="adjust-decrease" />
                    <Label htmlFor="adjust-decrease">Remove stock</Label>
                  </div>
                </RadioGroup>
              </FormControl>
            </FormItem>
          )}
        />
        <FormField
          control={form.control}
          name="quantity"
          render={({ field }) => (
            <FormItem className="max-w-40">
              <FormLabel>Quantity</FormLabel>
              <FormControl>
                <Input
                  type="number"
                  inputMode="numeric"
                  min={1}
                  step={1}
                  {...field}
                />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />
        <FormField
          control={form.control}
          name="reason"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Reason (optional)</FormLabel>
              <FormControl>
                <Input
                  placeholder="For example: delivery received"
                  {...field}
                />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />
        <div>
          <Button type="submit" pending={adjust.isPending}>
            Apply adjustment
          </Button>
        </div>
      </form>
    </Form>
  );
}
