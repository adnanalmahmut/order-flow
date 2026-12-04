'use client';

import {
  AppShell,
  SidebarLink,
  SidebarSection,
} from '@repo/ui/layout/app-shell';
import { ThemeToggle } from '@repo/ui/theme/theme-toggle';
import { LayoutDashboard } from 'lucide-react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import type { ReactNode } from 'react';

import { Brand } from '@/components/brand';
import { AccountMenu } from '@/features/auth';

export function ConsoleShell({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  return (
    <AppShell
      brand={<Brand />}
      appName="Admin"
      actions={
        <>
          <ThemeToggle />
          <AccountMenu />
        </>
      }
      navigation={
        <SidebarSection>
          <SidebarLink active={pathname === '/'}>
            <Link href="/">
              <LayoutDashboard aria-hidden="true" /> Overview
            </Link>
          </SidebarLink>
        </SidebarSection>
      }
    >
      {children}
    </AppShell>
  );
}
