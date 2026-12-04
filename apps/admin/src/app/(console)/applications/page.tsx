import type { Metadata } from 'next';

import { ApplicationsListView } from '@/features/applications';

export const metadata: Metadata = { title: 'Applications' };

export default function Page() {
  return <ApplicationsListView />;
}
