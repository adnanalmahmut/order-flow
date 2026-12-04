import type { Metadata } from 'next';

import { ProductEditorView } from '@/features/products';

export const metadata: Metadata = { title: 'New product' };

export default function Page() {
  return <ProductEditorView />;
}
