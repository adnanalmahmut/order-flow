'use client';

import { Menu } from 'lucide-react';
import { useState, type ReactNode } from 'react';

import { Button } from '../components/button';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from '../components/sheet';
import { Container } from './container';

export interface SiteHeaderProps {
  brand: ReactNode;
  navigation: ReactNode;
  actions?: ReactNode;
  /** Mobile navigation content; defaults to `navigation`. */
  mobileNavigation?: ReactNode;
}

// KAF blocks/Header.tsx: sticky glass bar. The mobile menu is a Sheet, which
// adds the focus trap, Escape handling and focus return KAF's dropdown lacked.
export function SiteHeader({
  brand,
  navigation,
  actions,
  mobileNavigation,
}: SiteHeaderProps) {
  const [open, setOpen] = useState(false);
  return (
    <header className="sticky top-0 z-(--z-header) border-b bg-background/90 shadow-glass backdrop-blur-lg supports-[backdrop-filter]:bg-background/75">
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:fixed focus:start-3 focus:top-3 focus:z-(--z-overlay) focus:rounded-full focus:bg-primary focus:px-4 focus:py-2 focus:text-primary-foreground"
      >
        Skip to content
      </a>
      <Container className="flex h-nav items-center gap-4">
        {brand}
        <nav aria-label="Main" className="hidden flex-1 md:block">
          {navigation}
        </nav>
        <div className="ms-auto flex items-center gap-2">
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
  );
}

export function SiteFooter({ children }: { children: ReactNode }) {
  return (
    <footer className="border-t bg-canvas">
      <Container className="py-10 text-sm text-muted-foreground">
        {children}
      </Container>
    </footer>
  );
}
