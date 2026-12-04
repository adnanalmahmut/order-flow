import type { Metadata } from 'next';

import { OrderDetailView } from '@/features/orders';

export const metadata: Metadata = { title: 'Order' };

export default async function Page({
  params,
}: PageProps<'/o/[organizationId]/orders/[orderId]'>) {
  const { orderId } = await params;
  return <OrderDetailView orderId={orderId} />;
}
