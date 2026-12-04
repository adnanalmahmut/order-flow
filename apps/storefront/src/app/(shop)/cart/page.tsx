import type { Metadata } from 'next';

import { CartView } from '@/features/cart';

export const metadata: Metadata = { title: 'Cart', robots: { index: false } };

export default function Page() {
  return <CartView />;
}
