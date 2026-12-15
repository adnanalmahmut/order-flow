import type { ReactNode } from 'react';

import { cn } from '../lib/utils';

export interface TickerItem {
  icon: ReactNode;
  label: string;
}

/**
 * Scrolling announcement band with yellow accent borders. The first item set
 * The first set is read once by assistive technology; the repeats are hidden.
 * Motion pauses on hover and focus, and stops with reduced motion.
 */
export function Ticker({
  items,
  label,
  className,
}: {
  items: TickerItem[];
  label: string;
  className?: string;
}) {
  return (
    <div
      className={cn(
        'ticker-shell relative overflow-hidden bg-highlight py-1.5',
        className,
      )}
    >
      <div className="ticker overflow-hidden bg-brand text-on-brand">
        <ul aria-label={label} className="ticker-track flex w-max items-center">
          {[0, 1, 2].map((group) =>
            items.map((item) => (
              <li
                key={`${group}-${item.label}`}
                aria-hidden={group > 0 ? true : undefined}
                className="flex flex-none items-center gap-2 px-4 py-2 text-sm font-semibold-plus whitespace-nowrap md:px-6 md:py-2.5 md:text-body [&_svg]:size-4 [&_svg]:text-highlight md:[&_svg]:size-5"
              >
                {item.icon}
                <span>{item.label}</span>
              </li>
            )),
          )}
        </ul>
      </div>
    </div>
  );
}
