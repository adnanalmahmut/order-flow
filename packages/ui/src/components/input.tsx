import type { ComponentProps } from 'react';

import { cn } from '../lib/utils';

export const fieldClasses =
  'w-full min-w-0 rounded-sm border border-input bg-background px-3 text-sm text-foreground transition-colors placeholder:text-subtle-foreground hover:border-foreground/60 disabled:cursor-not-allowed disabled:bg-muted disabled:opacity-60 aria-invalid:border-danger';

export function Input({
  className,
  type = 'text',
  ...props
}: ComponentProps<'input'>) {
  return (
    <input
      data-slot="input"
      type={type}
      className={cn(fieldClasses, 'h-10 py-2', className)}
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
