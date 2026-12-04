import { DropdownMenuItem } from '@repo/ui/components/dropdown-menu';
import { SiteFooter, SiteHeader } from '@repo/ui/layout/site-header';
import { ThemeToggle } from '@repo/ui/theme/theme-toggle';
import { Receipt, UserRound } from 'lucide-react';
import Link from 'next/link';
import type { ReactNode } from 'react';

import { Brand } from '@/components/brand';
import { AccountMenu } from '@/features/auth';
import { CartButton } from '@/features/cart';

const NAV = [
  { href: '/products', label: 'Products' },
  { href: '/stores', label: 'Stores' },
] as const;

export default function ShopLayout({ children }: { children: ReactNode }) {
  const merchantOrigin = process.env.MERCHANT_APP_ORIGIN;
  const navigation = (
    <ul className="flex flex-col gap-1 md:flex-row md:items-center">
      {NAV.map((item) => (
        <li key={item.href}>
          <Link
            href={item.href}
            className="block rounded-full px-3 py-2 text-sm font-medium hover:bg-accent"
          >
            {item.label}
          </Link>
        </li>
      ))}
    </ul>
  );
  return (
    <div className="flex min-h-dvh flex-col bg-background">
      <SiteHeader
        brand={<Brand />}
        navigation={navigation}
        actions={
          <>
            <CartButton />
            <ThemeToggle />
            <AccountMenu>
              <DropdownMenuItem asChild>
                <Link href="/account/orders">
                  <Receipt aria-hidden="true" /> Your orders
                </Link>
              </DropdownMenuItem>
              <DropdownMenuItem asChild>
                <Link href="/account">
                  <UserRound aria-hidden="true" /> Account
                </Link>
              </DropdownMenuItem>
            </AccountMenu>
          </>
        }
      />
      <main id="main" className="flex-1">
        {children}
      </main>
      <SiteFooter>
        <div className="flex flex-wrap items-center justify-between gap-4">
          <p>
            OrderFlow — independent stores, one checkout. Prices in US dollars.
          </p>
          {merchantOrigin ? (
            <a
              href={merchantOrigin}
              className="font-semibold text-link hover:underline"
            >
              Sell on OrderFlow
            </a>
          ) : null}
        </div>
      </SiteFooter>
    </div>
  );
}
