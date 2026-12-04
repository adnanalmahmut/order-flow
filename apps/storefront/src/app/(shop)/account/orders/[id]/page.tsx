import type { Metadata } from 'next';

import { OrderView } from '@/features/orders';

export const metadata: Metadata = { title: 'Order', robots: { index: false } };

export default async function OrderPage({
  params,
  searchParams,
}: PageProps<'/account/orders/[id]'>) {
  const [{ id }, { placed }] = await Promise.all([params, searchParams]);
  return <OrderView checkoutId={id} placed={placed === '1'} />;
}
