import { DropdownMenuItem } from '@repo/ui/components/dropdown-menu';
import { SiteFooter, SiteHeader } from '@repo/ui/layout/site-header';
import { ThemeToggle } from '@repo/ui/theme/theme-toggle';
import { Receipt, UserRound } from 'lucide-react';
import Link from 'next/link';
import type { ReactNode } from 'react';

import { Brand } from '@/components/brand';
import { AccountMenu } from '@/features/auth';
import { CartButton } from '@/features/cart';
import { merchantOrigin as readMerchantOrigin } from '@/lib/merchant-origin';

const NAV = [
  { href: '/', label: 'Home' },
  { href: '/products', label: 'Products' },
  { href: '/stores', label: 'Stores' },
] as const;

const footerLink =
  'text-sm text-muted-foreground transition-colors hover:text-primary';

export default function ShopLayout({ children }: { children: ReactNode }) {
  const merchantOrigin = readMerchantOrigin();
  const navigation = (
    <ul className="flex flex-col gap-1 md:flex-row md:items-center md:gap-3.5 lg:gap-6">
      {NAV.map((item) => (
        <li key={item.href}>
          <Link
            href={item.href}
            className="block rounded-xs py-2 text-base transition-colors hover:text-primary md:py-0 md:text-sm dark:hover:text-brand-ice"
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
            <ThemeToggle />
            <CartButton />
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
      <SiteFooter
        brand={<Brand />}
        description="Independent stores, one cart and one checkout."
        columns={[
          {
            title: 'Shop',
            links: (
              <>
                <Link href="/products" className={footerLink}>
                  Products
                </Link>
                <Link href="/stores" className={footerLink}>
                  Stores
                </Link>
                <Link href="/cart" className={footerLink}>
                  Your cart
                </Link>
              </>
            ),
          },
          {
            title: 'Your account',
            links: (
              <>
                <Link href="/account/orders" className={footerLink}>
                  Orders
                </Link>
                <Link href="/account" className={footerLink}>
                  Account settings
                </Link>
              </>
            ),
          },
          ...(merchantOrigin
            ? [
                {
                  title: 'Sell',
                  links: (
                    <>
                      <a
                        href={`${merchantOrigin}/apply`}
                        className={footerLink}
                      >
                        Sell on OrderFlow
                      </a>
                      <a href={merchantOrigin} className={footerLink}>
                        Merchant sign in
                      </a>
                    </>
                  ),
                },
              ]
            : []),
        ]}
        bottom={
          <>
            <small className="text-xs">© OrderFlow</small>
            <small className="text-xs">Prices in US dollars.</small>
          </>
        }
      />
    </div>
  );
}
