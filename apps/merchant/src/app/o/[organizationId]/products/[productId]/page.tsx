import type { Metadata } from 'next';

import { ProductEditorView } from '@/features/products';

export const metadata: Metadata = { title: 'Product' };

export default async function Page({
  params,
}: PageProps<'/o/[organizationId]/products/[productId]'>) {
  const { productId } = await params;
  return <ProductEditorView productId={productId} />;
}
