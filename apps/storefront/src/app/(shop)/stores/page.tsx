import type { Metadata } from 'next';

import { StoresView } from '@/features/catalog';

export const metadata: Metadata = { title: 'Stores' };
export const dynamic = 'force-dynamic';

export default function StoresPage() {
  return <StoresView />;
}
