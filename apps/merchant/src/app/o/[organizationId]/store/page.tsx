import type { Metadata } from 'next';

import { StoreView } from '@/features/store-settings';

export const metadata: Metadata = { title: 'Store' };

export default function Page() {
  return <StoreView />;
}
