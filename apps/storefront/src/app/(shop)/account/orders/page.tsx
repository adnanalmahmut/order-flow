import type { Metadata } from 'next';

import { OrdersView } from '@/features/orders';

export const metadata: Metadata = {
  title: 'Your orders',
  robots: { index: false },
};

export default function Page() {
  return <OrdersView />;
}
