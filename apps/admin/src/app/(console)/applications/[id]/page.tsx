import type { Metadata } from 'next';

import { ApplicationDetailView } from '@/features/applications';

export const metadata: Metadata = { title: 'Application' };

export default async function Page({
  params,
}: PageProps<'/applications/[id]'>) {
  const { id } = await params;
  return <ApplicationDetailView applicationId={id} />;
}
