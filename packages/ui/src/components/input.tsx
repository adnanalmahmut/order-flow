import type { ComponentProps } from 'react';

import { cn } from '../lib/utils';

// KAF AuthModalBlock FIELD_CLASS: a filled field on the muted surface with a
// primary focus border. The border keeps the AA 3:1 `--input` color (KAF's
// border-subtle is too faint to identify the control).
export const fieldClasses =
  'w-full min-w-0 rounded-sm border border-input bg-muted px-3.5 text-sm text-foreground transition-colors placeholder:text-subtle-foreground hover:border-foreground/60 focus-visible:border-primary disabled:cursor-not-allowed disabled:opacity-60 aria-invalid:border-danger';

export function Input({
  className,
  type = 'text',
  ...props
}: ComponentProps<'input'>) {
  return (
    <input
      data-slot="input"
      type={type}
      className={cn(fieldClasses, 'h-11 py-2', className)}
      {...props}
    />
  );
}

export function Textarea({ className, ...props }: ComponentProps<'textarea'>) {
  return (
    <textarea
      data-slot="textarea"
      className={cn(fieldClasses, 'min-h-24 py-2.5 leading-relaxed', className)}
      {...props}
    />
  );
}
