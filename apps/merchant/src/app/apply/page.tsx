import { getServerSession } from '@repo/api-client/server';
import { AccessShell } from '@repo/ui/layout/access-shell';
import type { Metadata } from 'next';

import { Brand } from '@/components/brand';
import { SignInActions } from '@/features/auth';
import { ApplyView } from '@/features/onboarding';

export const metadata: Metadata = { title: 'Apply' };
export const dynamic = 'force-dynamic';

export default async function ApplyPage() {
  const session = await getServerSession();
  if (!session) {
    return (
      <AccessShell
        brand={<Brand />}
        title="Apply to sell"
        description="Sign in or create an account to apply."
        actions={<SignInActions returnTo="/apply" />}
      />
    );
  }
  return <ApplyView />;
}
