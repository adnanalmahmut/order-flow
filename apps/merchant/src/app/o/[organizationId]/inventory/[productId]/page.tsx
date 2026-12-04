import type { Metadata } from 'next';

import { StockView } from '@/features/inventory';

export const metadata: Metadata = { title: 'Stock' };

export default async function Page({
  params,
}: PageProps<'/o/[organizationId]/inventory/[productId]'>) {
  const { productId } = await params;
  return <StockView productId={productId} />;
}
