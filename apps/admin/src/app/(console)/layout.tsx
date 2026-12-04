import { AccessShell } from '@repo/ui/layout/access-shell';
import type { ReactNode } from 'react';

import { Brand } from '@/components/brand';
import { SignInActions, SignOutAction } from '@/features/auth';
import { ConsoleShell } from '@/features/console';
import { getConsoleAccess } from '@/features/console/server';

export const dynamic = 'force-dynamic';

export default async function ConsoleLayout({
  children,
}: {
  children: ReactNode;
}) {
  const access = await getConsoleAccess();
  if (access.kind === 'anonymous') {
    return (
      <AccessShell
        brand={<Brand />}
        title="OrderFlow Admin"
        description="Sign in with a platform administrator account."
        actions={<SignInActions />}
      />
    );
  }
  if (access.kind === 'forbidden') {
    return (
      <AccessShell
        brand={<Brand />}
        title="No access"
        description={`${access.session.user.email} is not a platform administrator. Sign in with an administrator account.`}
        actions={<SignOutAction />}
      />
    );
  }
  return (
    <ConsoleShell
      administrator={{
        userId: access.session.user.id,
        role: access.session.user.role ?? '',
      }}
    >
      {children}
    </ConsoleShell>
  );
}
