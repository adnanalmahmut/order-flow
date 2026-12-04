import { ChevronLeft, ChevronRight } from 'lucide-react';

import { cn } from '../lib/utils';
import { Button } from './button';

export interface CursorPagerProps {
  hasPrevious: boolean;
  hasNext: boolean;
  onPrevious: () => void;
  onNext: () => void;
  pending?: boolean;
  /** For example "Page 2"; totals are unknown with cursor pagination. */
  status?: string;
  className?: string;
}

/** Previous/next navigation over cursor-paged results (no page numbers or totals). */
export function CursorPager({
  hasPrevious,
  hasNext,
  onPrevious,
  onNext,
  pending = false,
  status,
  className,
}: CursorPagerProps) {
  if (!hasPrevious && !hasNext) return null;
  return (
    <nav
      aria-label="Pagination"
      className={cn('flex items-center justify-between gap-3 pt-4', className)}
    >
      <Button
        variant="ghost"
        size="sm"
        onClick={onPrevious}
        disabled={!hasPrevious || pending}
      >
        <ChevronLeft aria-hidden="true" />
        Previous
      </Button>
      {status ? (
        <p className="text-xs text-muted-foreground" aria-live="polite">
          {status}
        </p>
      ) : null}
      <Button
        variant="ghost"
        size="sm"
        onClick={onNext}
        disabled={!hasNext || pending}
      >
        Next
        <ChevronRight aria-hidden="true" />
      </Button>
    </nav>
  );
}
