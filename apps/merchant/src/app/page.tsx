import { getServerSession } from '@repo/api-client/server';
import { AccessShell } from '@repo/ui/layout/access-shell';

import { Brand } from '@/components/brand';
import { SignInActions } from '@/features/auth';

export const dynamic = 'force-dynamic';

export default async function MerchantEntryPage() {
  const session = await getServerSession();
  if (!session) {
    return (
      <AccessShell
        brand={<Brand />}
        title="Sell on OrderFlow"
        description="Sign in to manage your store, or create an account and apply to open one."
        actions={<SignInActions />}
      />
    );
  }
  return (
    <AccessShell
      brand={<Brand />}
      title={`Welcome, ${session.user.name}`}
      description="Your store workspace is being prepared."
    />
  );
}
