import type { Metadata } from 'next';

import { CheckoutsListView } from '@/features/checkouts';

export const metadata: Metadata = { title: 'Orders' };

export default function Page() {
  return <CheckoutsListView />;
}
