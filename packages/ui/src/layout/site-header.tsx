'use client';

import { Menu } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';

import { Button } from '../components/button';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from '../components/sheet';
import { cn } from '../lib/utils';
import { Container } from './container';

export interface SiteHeaderProps {
  brand: ReactNode;
  navigation: ReactNode;
  actions?: ReactNode;
  /** Mobile navigation content; defaults to `navigation`. */
  mobileNavigation?: ReactNode;
}

const SCROLL_THRESHOLD = 24;

/**
 * KAF blocks/Header.tsx: transparent over the page's hero band at the top,
 * then a floating glass bar once the page scrolls. The slot keeps its height
 * so content never jumps. The mobile menu is a Sheet, which adds the focus
 * trap, Escape handling and focus return KAF's dropdown lacked.
 */
export function SiteHeader({
  brand,
  navigation,
  actions,
  mobileNavigation,
}: SiteHeaderProps) {
  const [open, setOpen] = useState(false);
  const [scrolled, setScrolled] = useState(false);
  useEffect(() => {
    const update = () => setScrolled(window.scrollY > SCROLL_THRESHOLD);
    update();
    window.addEventListener('scroll', update, { passive: true });
    return () => window.removeEventListener('scroll', update);
  }, []);

  return (
    <div className="relative z-(--z-header) h-nav" data-slot="site-header">
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:fixed focus:start-3 focus:top-3 focus:z-(--z-overlay) focus:rounded-full focus:bg-primary focus:px-4 focus:py-2 focus:text-primary-foreground"
      >
        Skip to content
      </a>
      <header
        data-scrolled={scrolled || undefined}
        className={cn(
          'z-(--z-header)',
          scrolled
            ? 'header-glass pointer-events-none fixed inset-x-0 top-2.5 md:top-3'
            : 'relative',
        )}
      >
        <Container
          className={cn(
            'relative flex items-center justify-between gap-2.5 rounded-md border transition-[background,border-color,box-shadow,padding,height] duration-300 md:gap-5',
            scrolled
              ? 'pointer-events-auto h-14 border-border bg-surface-glass px-4 shadow-glass backdrop-blur-md md:h-nav'
              : 'h-nav border-transparent',
          )}
        >
          {brand}
          <nav
            aria-label="Main"
            className="hidden items-center text-sm font-semibold-plus whitespace-nowrap md:flex"
          >
            {navigation}
          </nav>
          <div className="flex flex-none items-center gap-2 md:gap-2.5">
            {actions}
            <Sheet open={open} onOpenChange={setOpen}>
              <SheetTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon"
                  className="md:hidden"
                  aria-label="Open menu"
                >
                  <Menu aria-hidden="true" />
                </Button>
              </SheetTrigger>
              <SheetContent
                side="end"
                onClick={(event) =>
                  (event.target as HTMLElement).closest('a') && setOpen(false)
                }
              >
                <SheetHeader>
                  <SheetTitle>Menu</SheetTitle>
                  <SheetDescription className="sr-only">
                    Site navigation
                  </SheetDescription>
                </SheetHeader>
                <nav aria-label="Main" className="px-5 pb-6">
                  {mobileNavigation ?? navigation}
                </nav>
              </SheetContent>
            </Sheet>
          </div>
        </Container>
      </header>
    </div>
  );
}

export interface SiteFooterColumn {
  title: string;
  links: ReactNode;
}

/**
 * KAF blocks/Footer.tsx: the logo and a short description, link columns, and
 * a bottom bar for the copyright line.
 */
export function SiteFooter({
  brand,
  description,
  columns,
  bottom,
}: {
  brand: ReactNode;
  description: ReactNode;
  columns: SiteFooterColumn[];
  bottom: ReactNode;
}) {
  return (
    <footer className="pt-section-gap">
      <Container>
        <div className="grid grid-cols-2 items-start gap-4 pb-8 sm:gap-x-4 sm:gap-y-6 md:grid-cols-[1.35fr_1fr_1fr_0.8fr] md:gap-8">
          <div className="col-span-full flex flex-col items-center text-center md:col-span-1 md:items-start md:text-start">
            {brand}
            <p className="mx-auto my-2 max-w-56 text-sm leading-relaxed text-muted-foreground md:mx-0 md:mt-2.5 md:mb-0">
              {description}
            </p>
          </div>
          {columns.map((column) => (
            <div
              key={column.title}
              className="flex flex-col gap-2 text-sm text-muted-foreground"
            >
              <h2 className="mb-1.5 text-sm font-semibold text-foreground">
                {column.title}
              </h2>
              <div className="flex flex-col items-start gap-2">
                {column.links}
              </div>
            </div>
          ))}
        </div>
        <div className="flex min-h-nav flex-wrap items-center justify-between gap-2 border-t py-2 text-xs text-muted-foreground md:gap-4 md:py-0">
          {bottom}
        </div>
      </Container>
    </footer>
  );
}
