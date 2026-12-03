import { SiteFooter, SiteHeader } from '@repo/ui/layout/site-header';
import { ThemeToggle } from '@repo/ui/theme/theme-toggle';
import type { ReactNode } from 'react';

import { Brand } from '@/components/brand';
import { AccountMenu } from '@/features/auth';

export default function ShopLayout({ children }: { children: ReactNode }) {
  return (
    <div className="flex min-h-dvh flex-col bg-background">
      <SiteHeader
        brand={<Brand />}
        navigation={null}
        actions={
          <>
            <ThemeToggle />
            <AccountMenu />
          </>
        }
      />
      <main id="main" className="flex-1">
        {children}
      </main>
      <SiteFooter>
        <p>
          OrderFlow — independent stores, one checkout. Prices in US dollars.
        </p>
      </SiteFooter>
    </div>
  );
}
