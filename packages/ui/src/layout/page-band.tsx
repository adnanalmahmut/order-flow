import type { ReactNode } from 'react';

import { LoopDecoration } from '../components/loop-decoration';
import { cn } from '../lib/utils';
import { Container } from './container';

/**
 * KAF hero band for an inner page: the soft blue wash and loop decoration,
 * reaching up under the transparent site header, with the page's heading.
 */
export function PageBand({
  eyebrow,
  title,
  description,
  actions,
  breadcrumb,
  children,
  className,
}: {
  eyebrow?: ReactNode;
  title: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  breadcrumb?: ReactNode;
  /** Extra content under the heading, such as filters. */
  children?: ReactNode;
  className?: string;
}) {
  return (
    <div
      className={cn(
        'hero-band relative -mt-nav overflow-hidden pt-nav',
        className,
      )}
    >
      <div className="decor-bounds" aria-hidden="true">
        <LoopDecoration className="-end-40 -top-56 size-130 rotate-12 text-loop-hero-soft opacity-70" />
      </div>
      <Container className="relative z-10 flex flex-col gap-4 pt-8 pb-10 md:pt-12 md:pb-14">
        {breadcrumb}
        <div className="flex flex-wrap items-end justify-between gap-5">
          <div className="flex max-w-2xl min-w-0 flex-col items-start gap-2">
            {eyebrow}
            <h1 className="text-h2 font-semibold tracking-tight text-balance">
              {title}
            </h1>
            {description ? (
              <p className="text-body leading-relaxed text-muted-foreground">
                {description}
              </p>
            ) : null}
          </div>
          {actions ? (
            <div className="flex flex-wrap items-center gap-2.5">{actions}</div>
          ) : null}
        </div>
        {children}
      </Container>
    </div>
  );
}
