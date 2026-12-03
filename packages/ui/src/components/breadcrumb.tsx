import { ChevronRight } from 'lucide-react';
import { Fragment, type ReactNode } from 'react';

import { cn } from '../lib/utils';

export interface BreadcrumbItem {
  label: string;
  /** A link element for ancestors (supplied by the app's router); omitted for the current page. */
  link?: ReactNode;
}

export function Breadcrumb({
  items,
  className,
}: {
  items: BreadcrumbItem[];
  className?: string;
}) {
  return (
    <nav aria-label="Breadcrumb" className={className}>
      <ol className="flex flex-wrap items-center gap-1.5 text-sm text-muted-foreground">
        {items.map((item, index) => {
          const current = index === items.length - 1;
          return (
            <Fragment key={`${item.label}-${index}`}>
              <li
                className={cn(
                  'inline-flex items-center',
                  current && 'font-medium text-foreground',
                )}
                aria-current={current ? 'page' : undefined}
              >
                {current || !item.link ? item.label : item.link}
              </li>
              {current ? null : (
                <li role="presentation" aria-hidden="true">
                  <ChevronRight className="size-3.5" />
                </li>
              )}
            </Fragment>
          );
        })}
      </ol>
    </nav>
  );
}
