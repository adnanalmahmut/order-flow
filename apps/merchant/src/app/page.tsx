import { getServerSession } from '@repo/api-client/server';
import { AccessShell } from '@repo/ui/layout/access-shell';
import type { Route } from 'next';
import { redirect } from 'next/navigation';

import { Brand } from '@/components/brand';
import { SignInActions } from '@/features/auth';
import { OrganizationPicker } from '@/features/workspace';
import { listOrganizations } from '@/features/workspace/server';

export const dynamic = 'force-dynamic';

/** Routes a merchant to their store, to the application, or to a choice. */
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
  const organizations = await listOrganizations();
  if (organizations.length === 0) redirect('/apply');
  if (organizations.length === 1)
    redirect(`/o/${organizations[0]!.id}` as Route);
  return <OrganizationPicker organizations={organizations} />;
}
