import { BadgeCheck } from 'lucide-react';
import type { ReactNode } from 'react';

import { cn } from '../lib/utils';

/** KAF Eyebrow: the small pill above a section heading. */
export function Eyebrow({
  children,
  icon,
  className,
}: {
  children: ReactNode;
  icon?: ReactNode;
  className?: string;
}) {
  return (
    <span
      className={cn(
        'inline-flex w-max max-w-full items-center gap-1.5 rounded-full bg-secondary px-3.5 py-1.5 text-xs font-semibold-plus text-secondary-foreground [&_svg]:size-4',
        className,
      )}
    >
      {icon ?? <BadgeCheck aria-hidden="true" />}
      <span>{children}</span>
    </span>
  );
}
