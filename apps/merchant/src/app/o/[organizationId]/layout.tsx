import { AccessShell } from '@repo/ui/layout/access-shell';
import type { ReactNode } from 'react';

import { Brand } from '@/components/brand';
import { SignInActions, SignOutAction } from '@/features/auth';
import { WorkspaceShell } from '@/features/workspace';
import { getWorkspaceAccess } from '@/features/workspace/server';

export const dynamic = 'force-dynamic';

export default async function WorkspaceLayout({
  children,
  params,
}: LayoutProps<'/o/[organizationId]'>) {
  const { organizationId } = await params;
  const access = await getWorkspaceAccess(organizationId);
  if (access.kind === 'anonymous') {
    return (
      <AccessShell
        brand={<Brand />}
        title="Sign in to continue"
        description="Sign in with the account that manages this store."
        actions={<SignInActions returnTo={`/o/${organizationId}`} />}
      />
    );
  }
  if (access.kind === 'forbidden') {
    return (
      <AccessShell
        brand={<Brand />}
        title="No access to this store"
        description={`${access.session.user.email} is not a member of this organization.`}
        actions={<SignOutAction />}
      />
    );
  }
  return (
    <WorkspaceShell
      workspace={{
        organizationId,
        organizationName: access.store.name,
        role: access.role,
      }}
    >
      {children as ReactNode}
    </WorkspaceShell>
  );
}
