import type { Metadata } from 'next';

import { StoreDetailView } from '@/features/stores';

export const metadata: Metadata = { title: 'Store' };

export default async function Page({ params }: PageProps<'/stores/[id]'>) {
  const { id } = await params;
  return <StoreDetailView storeId={id} />;
}
