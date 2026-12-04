'use client';

import { Button } from '@repo/ui/components/button';
import { Minus, Plus } from 'lucide-react';

import { MAX_QUANTITY } from '../api/cart-queries';

export function QuantityStepper({
  value,
  onChange,
  label,
  disabled = false,
  min = 1,
}: {
  value: number;
  onChange: (value: number) => void;
  label: string;
  disabled?: boolean;
  min?: number;
}) {
  return (
    <div
      role="group"
      aria-label={label}
      className="inline-flex items-center rounded-full border"
    >
      <Button
        variant="ghost"
        size="icon-sm"
        aria-label="Decrease quantity"
        disabled={disabled || value <= min}
        onClick={() => onChange(value - 1)}
      >
        <Minus aria-hidden="true" />
      </Button>
      <output
        aria-live="polite"
        className="min-w-8 text-center text-sm font-semibold tabular-nums"
      >
        {value}
      </output>
      <Button
        variant="ghost"
        size="icon-sm"
        aria-label="Increase quantity"
        disabled={disabled || value >= MAX_QUANTITY}
        onClick={() => onChange(value + 1)}
      >
        <Plus aria-hidden="true" />
      </Button>
    </div>
  );
}
