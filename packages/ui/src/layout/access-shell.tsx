import type { ReactNode } from 'react';

/**
 * Entry screen for protected applications when the visitor may not see the
 * app yet (signed out, or signed in without access). Renders no app data.
 */
export function AccessShell({
  brand,
  title,
  description,
  actions,
  footer,
}: {
  brand: ReactNode;
  title: string;
  description: ReactNode;
  actions?: ReactNode;
  footer?: ReactNode;
}) {
  return (
    <div className="flex min-h-dvh flex-col bg-canvas">
      <header className="flex h-nav items-center px-5 sm:px-8">{brand}</header>
      <main
        id="main"
        className="flex flex-1 items-center justify-center px-4 pb-16"
      >
        <div className="flex w-full max-w-md flex-col items-center gap-5 rounded-md border bg-card p-8 text-center shadow-card sm:p-10">
          <h1 className="text-2xl font-semibold tracking-tight">{title}</h1>
          <div className="text-sm leading-relaxed text-muted-foreground">
            {description}
          </div>
          {actions ? (
            <div className="flex w-full flex-col gap-2 sm:flex-row sm:justify-center">
              {actions}
            </div>
          ) : null}
        </div>
      </main>
      {footer ? (
        <footer className="px-5 pb-6 text-center text-xs text-muted-foreground">
          {footer}
        </footer>
      ) : null}
    </div>
  );
}
