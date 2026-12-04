import { LoaderCircle } from 'lucide-react';

import { cn } from '../lib/utils';

/** Decorative progress glyph; pair it with text or an accessible label. */
export function Spinner({ className }: { className?: string }) {
  return (
    <LoaderCircle
      aria-hidden="true"
      className={cn('size-4 animate-spin', className)}
    />
  );
}
