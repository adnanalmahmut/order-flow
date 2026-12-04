'use client';

import { Badge } from '@repo/ui/components/badge';
import {
  AppShell,
  SidebarLink,
  SidebarSection,
} from '@repo/ui/layout/app-shell';
import { ThemeToggle } from '@repo/ui/theme/theme-toggle';
import {
  Boxes,
  LayoutDashboard,
  Package,
  Receipt,
  Store,
  Users,
} from 'lucide-react';
import type { Route } from 'next';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import type { ReactNode } from 'react';

import { Brand } from '@/components/brand';
import { AccountMenu } from '@/features/auth';

import {
  workspacePath,
  WorkspaceProvider,
  type Workspace,
} from '../workspace-context';

const ROLE_LABEL: Record<string, string> = {
  owner: 'Owner',
  admin: 'Admin',
  member: 'Member',
};

const NAV = [
  { path: '', label: 'Overview', icon: LayoutDashboard },
  { path: '/store', label: 'Store', icon: Store },
  { path: '/products', label: 'Products', icon: Package },
  { path: '/inventory', label: 'Inventory', icon: Boxes },
  { path: '/orders', label: 'Orders', icon: Receipt },
  { path: '/team', label: 'Team', icon: Users },
];

export function WorkspaceShell({
  workspace,
  children,
}: {
  workspace: Workspace;
  children: ReactNode;
}) {
  const pathname = usePathname();
  const base = workspacePath(workspace.organizationId);
  return (
    <WorkspaceProvider workspace={workspace}>
      <AppShell
        brand={<Brand />}
        appName="Merchant"
        context={
          <div className="flex flex-col gap-1 rounded-sm bg-canvas px-3 py-2.5">
            <span className="truncate text-sm font-semibold">
              {workspace.organizationName}
            </span>
            <Badge tone="primary" size="sm">
              {ROLE_LABEL[workspace.role] ?? workspace.role}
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
            {NAV.map(({ path, label, icon: Icon }) => {
              const href = `${base}${path}`;
              const active =
                path === '' ? pathname === base : pathname.startsWith(href);
              return (
                <SidebarLink key={label} active={active}>
                  <Link href={href as Route}>
                    <Icon aria-hidden="true" /> {label}
                  </Link>
                </SidebarLink>
              );
            })}
          </SidebarSection>
        }
      >
        {children}
      </AppShell>
    </WorkspaceProvider>
  );
}
