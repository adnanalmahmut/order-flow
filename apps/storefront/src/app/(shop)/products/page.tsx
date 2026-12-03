import type { Metadata } from 'next';

import { ProductsView } from '@/features/catalog';

export const metadata: Metadata = { title: 'Products' };

export default async function ProductsPage({
  searchParams,
}: PageProps<'/products'>) {
  const { q, category } = await searchParams;
  return (
    <ProductsView
      q={typeof q === 'string' ? q : undefined}
      category={typeof category === 'string' ? category : undefined}
    />
  );
}
