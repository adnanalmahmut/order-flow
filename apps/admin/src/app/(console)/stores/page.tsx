import type { Metadata } from 'next';

import { StoresListView } from '@/features/stores';

export const metadata: Metadata = { title: 'Stores' };

export default function Page() {
  return <StoresListView />;
}
