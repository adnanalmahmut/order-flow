'use client';

import { Menu } from 'lucide-react';
import { Slot } from 'radix-ui';
import { useState, type ComponentProps, type ReactNode } from 'react';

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

export interface AppShellProps {
  /** Product mark and name, linking home. */
  brand: ReactNode;
  /** Application name for the mobile navigation dialog. */
  appName: string;
  navigation: ReactNode;
  /** Context and account controls shown at the end of the top bar. */
  actions?: ReactNode;
  /** Shown above the navigation, for example the organization switcher. */
  context?: ReactNode;
  children: ReactNode;
}

/** Shared dashboard frame for the merchant and admin applications. */
export function AppShell({
  brand,
  appName,
  navigation,
  actions,
  context,
  children,
}: AppShellProps) {
  const [open, setOpen] = useState(false);
  return (
    <div className="min-h-dvh bg-canvas">
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:fixed focus:start-3 focus:top-3 focus:z-(--z-overlay) focus:rounded-full focus:bg-primary focus:px-4 focus:py-2 focus:text-primary-foreground"
      >
        Skip to content
      </a>
      <aside className="fixed inset-y-0 start-0 z-(--z-header) hidden w-64 flex-col border-e bg-sidebar text-sidebar-foreground lg:flex">
        <div className="flex h-nav items-center px-5">{brand}</div>
        {context ? <div className="px-3 pb-3">{context}</div> : null}
        <nav
          aria-label={`${appName} navigation`}
          className="flex-1 overflow-y-auto px-3 pb-6"
        >
          {navigation}
        </nav>
      </aside>
      <div className="lg:ps-64">
        <header className="sticky top-0 z-(--z-header) flex h-nav items-center gap-3 border-b bg-background/95 px-4 backdrop-blur supports-[backdrop-filter]:bg-background/80 sm:px-6">
          <Sheet open={open} onOpenChange={setOpen}>
            <SheetTrigger asChild>
              <Button
                variant="ghost"
                size="icon"
                className="lg:hidden"
                aria-label="Open navigation"
              >
                <Menu aria-hidden="true" />
              </Button>
            </SheetTrigger>
            <SheetContent
              side="start"
              className="gap-2 bg-sidebar"
              onClick={(event) =>
                (event.target as HTMLElement).closest('a') && setOpen(false)
              }
            >
              <SheetHeader>
                <SheetTitle>{appName}</SheetTitle>
                <SheetDescription className="sr-only">
                  Main navigation
                </SheetDescription>
              </SheetHeader>
              {context ? <div className="px-3">{context}</div> : null}
              <nav
                aria-label={`${appName} navigation`}
                className="overflow-y-auto px-3 pb-6"
              >
                {navigation}
              </nav>
            </SheetContent>
          </Sheet>
          <div className="lg:hidden">{brand}</div>
          <div className="ms-auto flex items-center gap-2">{actions}</div>
        </header>
        <main
          id="main"
          tabIndex={-1}
          className="mx-auto w-full max-w-7xl px-4 py-6 outline-none sm:px-6 lg:px-8 lg:py-8"
        >
          {children}
        </main>
      </div>
    </div>
  );
}

export function SidebarSection({
  title,
  children,
}: {
  title?: string;
  children: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-0.5 pt-4 first:pt-0">
      {title ? (
        <p className="px-3 pb-1 text-2xs font-semibold tracking-wide text-muted-foreground uppercase">
          {title}
        </p>
      ) : null}
      <ul className="flex flex-col gap-0.5">{children}</ul>
    </div>
  );
}

/** Wraps the app's link element; `active` marks the current section. */
export function SidebarLink({
  active = false,
  className,
  ...props
}: ComponentProps<typeof Slot.Root> & { active?: boolean }) {
  return (
    <li>
      <Slot.Root
        aria-current={active ? 'page' : undefined}
        className={cn(
          'flex h-10 items-center gap-3 rounded-full px-3 text-sm font-medium text-sidebar-foreground transition-colors hover:bg-accent [&_svg]:size-4 [&_svg]:shrink-0 [&_svg]:text-muted-foreground',
          active &&
            'bg-sidebar-active font-semibold text-sidebar-active-foreground hover:bg-sidebar-active [&_svg]:text-sidebar-active-foreground',
          className,
        )}
        {...props}
      />
    </li>
  );
}
