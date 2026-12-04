'use client';

import { Badge } from '@repo/ui/components/badge';
import {
  AppShell,
  SidebarLink,
  SidebarSection,
} from '@repo/ui/layout/app-shell';
import { ThemeToggle } from '@repo/ui/theme/theme-toggle';
import {
  ClipboardList,
  CreditCard,
  LayoutDashboard,
  Receipt,
  Store,
  Tags,
  Users,
} from 'lucide-react';
import type { Route } from 'next';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import type { ReactNode } from 'react';

import { Brand } from '@/components/brand';
import { AccountMenu } from '@/features/auth';

import { AdminProvider, type Administrator } from '../admin-context';

const ROLE_LABEL: Record<string, string> = {
  super_admin: 'Super admin',
  admin: 'Admin',
};

const NAV = [
  { href: '/', label: 'Overview', icon: LayoutDashboard },
  { href: '/applications', label: 'Applications', icon: ClipboardList },
  { href: '/stores', label: 'Stores', icon: Store },
  { href: '/categories', label: 'Categories', icon: Tags },
  { href: '/checkouts', label: 'Orders', icon: Receipt },
  { href: '/payments', label: 'Payments', icon: CreditCard },
  { href: '/users', label: 'Users', icon: Users },
] as const;

export function ConsoleShell({
  administrator,
  children,
}: {
  administrator: Administrator;
  children: ReactNode;
}) {
  const pathname = usePathname();
  return (
    <AdminProvider administrator={administrator}>
      <AppShell
        brand={<Brand />}
        appName="Admin"
        context={
          <div className="flex flex-col gap-1 rounded-sm bg-canvas px-3 py-2.5">
            <span className="truncate text-sm font-semibold">Platform</span>
            <Badge tone="primary" size="sm">
              {ROLE_LABEL[administrator.role] ?? administrator.role}
            </Badge>
          </div>
        }
        actions={
          <>
            <ThemeToggle />
            <AccountMenu />
          </>
        }
        navigation={
          <SidebarSection>
            {NAV.map(({ href, label, icon: Icon }) => (
              <SidebarLink
                key={href}
                active={
                  href === '/' ? pathname === '/' : pathname.startsWith(href)
                }
              >
                <Link href={href as Route}>
                  <Icon aria-hidden="true" /> {label}
                </Link>
              </SidebarLink>
            ))}
          </SidebarSection>
        }
      >
        {children}
      </AppShell>
    </AdminProvider>
  );
}
