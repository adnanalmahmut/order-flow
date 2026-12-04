import type { Metadata } from 'next';

import { ProductsListView } from '@/features/products';

export const metadata: Metadata = { title: 'Products' };

export default function Page() {
  return <ProductsListView />;
}
